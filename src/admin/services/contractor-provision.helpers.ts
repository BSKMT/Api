import { BadRequestException, ConflictException, Logger } from "@nestjs/common";
import { Model } from "mongoose";
import {
  UserDocument,
  UserRole,
  UserSubrole,
} from "../../users/schemas/user.schema";
import { getAuth, getMongoDb } from "../../auth/better-auth";
import { runWithStaffEmailProvisioning } from "../../auth/better-auth-hooks";
import { cleanupOrphanBetterAuthUser } from "../../auth/better-auth-user-sync.helper";
import { generateBskmtUsername } from "../../common/utils/username-generator.util";
import { maskEmail } from "../../common/utils/log-redact.util";
import {
  NormalizedStaffPayload,
  buildStaffProfileUpdate,
  buildStaffContractorInfo,
} from "./contractor-payload.helpers";

import type { BirdContactService } from "../../bird/bird-contact.service";

export interface ProvisionStaffOptions {
  userModel: Model<UserDocument>;
  norm: NormalizedStaffPayload;
  role: UserRole;
  subrol?: string | null;
  adminPermissions?: string[];
  assignedBranchId?: string | null;
  assignedBranchName?: string | null;
  tipoContrato: string;
  creatorUserId: string;
  logger: Logger;
  birdContactService?: BirdContactService;
}

export async function generateUniqueUsername(
  userModel: Model<UserDocument>,
  cedula: string,
  primerNombre: string,
  primerApellido: string,
): Promise<{ username: string; internalCode: string }> {
  let attempts = 0;
  while (attempts < 10) {
    const generated = generateBskmtUsername(
      cedula,
      primerNombre,
      primerApellido,
    );
    const exists = await userModel
      .findOne({ username: generated.username })
      .lean();
    if (!exists) {
      return {
        username: generated.username,
        internalCode: generated.internalCode,
      };
    }
    attempts++;
  }
  throw new ConflictException(
    "No fue posible generar un nombre de usuario único tras 10 intentos.",
  );
}

export interface CreateBetterAuthAccountParams {
  email: string;
  password: string;
  fullName: string;
  primerNombre: string;
  segundoNombre?: string;
  primerApellido: string;
  segundoApellido?: string;
}

export async function createBetterAuthAccount(
  params: CreateBetterAuthAccountParams,
  logger: Logger,
): Promise<string> {
  const {
    email,
    password,
    fullName,
    primerNombre,
    segundoNombre,
    primerApellido,
    segundoApellido,
  } = params;
  const auth = await getAuth();
  let betterAuthId: string;

  try {
    const authRes = await runWithStaffEmailProvisioning(() =>
      auth.api.signUpEmail({
        body: {
          email: email.toLowerCase(),
          password,
          name: fullName,
          primerNombre,
          segundoNombre: segundoNombre || "",
          primerApellido,
          segundoApellido: segundoApellido || "",
        },
      }),
    );

    betterAuthId = authRes?.user?.id || "";
  } catch (err: unknown) {
    const errMsg = err instanceof Error ? err.message : String(err);
    logger.error(
      `Error en auth.api.signUpEmail para ${maskEmail(email)}: ${errMsg}`,
    );
    throw new BadRequestException(
      "No fue posible registrar las credenciales de acceso. Verifica los datos e inténtalo nuevamente.",
    );
  }

  if (!betterAuthId) {
    const rawUser = await getMongoDb()
      .collection("user")
      .findOne({ email: email.toLowerCase() });
    if (rawUser) {
      betterAuthId = String(rawUser._id);
    } else {
      throw new BadRequestException(
        "No se pudo obtener el identificador de usuario de Better Auth.",
      );
    }
  }

  await getMongoDb()
    .collection("user")
    .updateOne(
      { email: email.toLowerCase() },
      { $set: { emailVerified: true } },
    );

  return betterAuthId;
}

export async function provisionStaffUser(options: ProvisionStaffOptions) {
  const {
    userModel,
    norm,
    role,
    subrol,
    adminPermissions,
    tipoContrato,
    creatorUserId,
    logger,
  } = options;

  if (
    subrol !== null &&
    subrol !== undefined &&
    !Object.values(UserSubrole).includes(subrol as UserSubrole)
  ) {
    throw new BadRequestException(
      `Subrol inválido. Opciones válidas: ${Object.values(UserSubrole).join(", ")} o null`,
    );
  }

  const { username, internalCode } = await generateUniqueUsername(
    userModel,
    norm.cedula,
    norm.primerNombre,
    norm.primerApellido,
  );

  const fullName =
    `${norm.primerNombre} ${norm.segundoNombre ? norm.segundoNombre + " " : ""}${norm.primerApellido} ${norm.segundoApellido || ""}`.trim();
  const betterAuthId = await createBetterAuthAccount(
    {
      email: norm.email,
      password: norm.password,
      fullName,
      primerNombre: norm.primerNombre,
      segundoNombre: norm.segundoNombre,
      primerApellido: norm.primerApellido,
      segundoApellido: norm.segundoApellido,
    },
    logger,
  );

  const contractorInfo = buildStaffContractorInfo(
    norm,
    subrol,
    tipoContrato,
    creatorUserId,
  );

  const updateFields: Record<string, unknown> = {
    email: norm.email,
    betterAuthId,
    username,
    internalCode,
    role,
    subrol: subrol ?? null,
    contractorInfo,
    emailVerified: true,
    isActive: true,
    profileCompleted: true,
    ...buildStaffProfileUpdate(norm),
  };

  if (adminPermissions) {
    updateFields.adminPermissions = adminPermissions;
  }
  if (options.assignedBranchId !== undefined) {
    updateFields.assignedBranchId = options.assignedBranchId || null;
  }
  if (options.assignedBranchName !== undefined) {
    updateFields.assignedBranchName = options.assignedBranchName || null;
  }

  let updatedUser: UserDocument;
  try {
    updatedUser = await userModel.findOneAndUpdate(
      { $or: [{ email: norm.email }, { betterAuthId }] },
      { $set: updateFields },
      { returnDocument: "after", upsert: true, runValidators: true },
    );

    await getMongoDb()
      .collection("user")
      .updateOne({ email: norm.email }, { $set: { username, role } });
  } catch (err: unknown) {
    await cleanupOrphanBetterAuthUser(getMongoDb(), betterAuthId, logger);
    throw err;
  }

  logger.log(
    `Personal provisionado: role="${role}", username="${username}", email="${maskEmail(norm.email)}" por=${creatorUserId}`,
  );

  options.birdContactService?.syncUser(updatedUser).catch(() => {});

  return {
    _id: updatedUser._id,
    username,
    email: norm.email,
    role,
    subrol: subrol ?? null,
    contractorInfo,
  };
}
