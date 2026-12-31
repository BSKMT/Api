import {
  BadRequestException,
  ForbiddenException,
  Logger,
  NotFoundException,
} from "@nestjs/common";
import { Model, Types } from "mongoose";
import {
  FriendRequest,
  REQUIRED_PROFILE_SECTIONS,
  UserDocument,
  UserRole,
  UserSubrole,
} from "./schemas/user.schema";
import { isSectionValid } from "./users-profile.helper";
import { maskUserId, sanitizeForLog } from "../common/utils/log-redact.util";

const STRICT_E164_REGEX = /^\+[1-9]\d{6,14}$/;
const OBJECT_ID_HEX_REGEX = /^[a-fA-F0-9]{24}$/;

export async function executeFindByPhone(
  userModel: Model<UserDocument>,
  phone: string,
): Promise<UserDocument | null> {
  if (typeof phone !== "string") return null;
  const trimmed = phone.trim();
  const raw = trimmed.replace(/\D/g, "");
  if (raw.length < 7) return null;
  const last10 = raw.slice(-10);
  return userModel
    .findOne({
      $or: [
        { phone: trimmed },
        { pendingPhone: trimmed },
        { "profile.contacto.celular": trimmed },
        { "profile.contacto.celular": last10 },
        { phone: last10 },
      ],
    })
    .lean();
}

export async function executeFindByVerifiedPhone(
  userModel: Model<UserDocument>,
  e164Phone: string,
): Promise<UserDocument | null> {
  if (typeof e164Phone !== "string") return null;
  const normalized = e164Phone.trim();
  if (!STRICT_E164_REGEX.test(normalized)) return null;
  return userModel
    .findOne({
      phone: normalized,
      phoneVerified: true,
    })
    .lean();
}

export async function executeAddFriendRequest(
  userModel: Model<UserDocument>,
  targetUserId: string,
  request: FriendRequest,
): Promise<boolean> {
  const res = await userModel.updateOne(
    {
      _id: targetUserId,
      "friendRequests.29": { $exists: false },
      friendRequests: {
        $not: {
          $elemMatch: {
            fromUserId: request.fromUserId,
            status: { $in: ["pending", "accepted"] },
          },
        },
      },
    },
    { $push: { friendRequests: request } },
  );
  return res.modifiedCount > 0;
}

export async function executeRespondToFriendRequest(
  userModel: Model<UserDocument>,
  userId: string,
  requestId: string,
  status: "accepted" | "declined",
): Promise<void> {
  if (
    !OBJECT_ID_HEX_REGEX.test(requestId) ||
    !Types.ObjectId.isValid(requestId)
  ) {
    throw new BadRequestException("ID de solicitud inválido");
  }
  const res = await userModel.updateOne(
    {
      _id: userId,
      friendRequests: {
        $elemMatch: {
          _id: new Types.ObjectId(requestId),
          status: "pending",
        },
      },
    },
    { $set: { "friendRequests.$.status": status } },
  );
  if (res.matchedCount === 0) {
    throw new NotFoundException(
      "Solicitud de amistad no encontrada o ya procesada",
    );
  }
}

export async function executeUpdateSubrol(
  userModel: Model<UserDocument>,
  logger: Logger,
  userId: string,
  subrol: UserSubrole | string | null,
  actorId?: string,
  actorRole?: string,
): Promise<UserDocument> {
  const user = await userModel.findById(userId);
  if (!user) {
    throw new NotFoundException("Usuario no encontrado");
  }
  const targetRole = user.role as UserRole;
  if (targetRole === UserRole.SUPERADMIN) {
    throw new ForbiddenException(
      "No se puede modificar el subrol de una cuenta de Superadministrador.",
    );
  }
  if (
    targetRole === UserRole.ADMIN &&
    actorRole !== (UserRole.SUPERADMIN as string)
  ) {
    throw new ForbiddenException(
      "Solo un Superadministrador puede modificar el subrol de una cuenta de Administrador.",
    );
  }
  const previousSubrol = user.subrol ?? null;
  user.subrol = subrol ?? null;
  const saved = await user.save();
  logger.log(
    `Subrol actualizado para usuario ${maskUserId(userId)} por actor ${maskUserId(actorId ?? "unknown")}: ${sanitizeForLog(String(previousSubrol ?? "none"))} -> ${sanitizeForLog(String(user.subrol ?? "none"))}`,
  );
  return saved;
}

export async function executeSaveProfileMotorcycleSection(
  userModel: Model<UserDocument>,
  userId: string,
  motoProfile: Record<string, unknown>,
): Promise<UserDocument> {
  const user = await userModel.findById(userId);
  if (!user) {
    throw new NotFoundException("Usuario no encontrado.");
  }
  const profile = user.profile ?? {};
  profile["motocicleta"] = motoProfile;
  user.profile = profile;

  const isComplete = isSectionValid(
    "motocicleta",
    motoProfile,
    Boolean(user.identityVerified),
  );
  const completedSections = [...(user.completedSections ?? [])];
  if (isComplete && !completedSections.includes("motocicleta")) {
    completedSections.push("motocicleta");
  }
  user.completedSections = completedSections;
  user.profileCompleted =
    REQUIRED_PROFILE_SECTIONS.every((s) => completedSections.includes(s)) &&
    Boolean(user.identityVerified);

  user.markModified("profile");
  return user.save();
}
