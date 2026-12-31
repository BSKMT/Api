import {
  BadRequestException,
  NotFoundException,
  ServiceUnavailableException,
} from "@nestjs/common";
import type { Model } from "mongoose";
import type { GarageMotorcycleDocument } from "./schemas/garage-motorcycle.schema";
import type { UsersService } from "../users/users.service";
import {
  RUNT_OWNER_DOC_REQUIRED_MESSAGE,
  type VerifikService,
} from "../verifik/verifik.service";
import { RUNT_VEHICLE_ALLOWED_DOC_TYPES } from "../verifik/verifik-runt.helpers";
import type { VerifikRuntVehicleRecord } from "../verifik/verifik.interfaces";
import { isActiveLegendMember } from "../common/utils/membership-access.util";
import {
  VALID_RUNT_PLATE_PATTERN,
  isVerifikUpstreamFailure,
  resolveOwnerQueryDocument,
} from "./garage-runt-document.helpers";
import {
  buildRuntUpstreamReporter,
  type RuntThrottleDeps,
} from "./garage-runt-throttle.helpers";
import { resolveRuntLookup } from "./garage-runt-lookup.helpers";
import {
  applyProfileFieldsToMotorcycle,
  applyProfileSyncWithRuntGuard,
  applyRuntSyncMetadata,
  buildVerifiedMotoProfile,
  extractPlateString,
} from "./garage-profile-mapping.helpers";

export interface ProfileSyncDeps {
  motorcycleModel: Model<GarageMotorcycleDocument>;
  usersService: UsersService;
  verifikService: VerifikService;
  throttle: RuntThrottleDeps;
}

async function resolveProfileMotorcycle(
  motorcycleModel: Model<GarageMotorcycleDocument>,
  userId: string,
  plate: string,
  isLegend: boolean,
): Promise<{ moto: GarageMotorcycleDocument | null; isNew: boolean }> {
  const existing = await motorcycleModel.findOne({ userId, plate });
  if (existing) {
    return { moto: existing, isNew: false };
  }

  const count = await motorcycleModel.countDocuments({ userId });
  if (!isLegend && count >= 1) {
    const primary = await motorcycleModel.findOne({
      userId,
      isPrimary: true,
    });
    return { moto: primary, isNew: false };
  }

  const newMoto = new motorcycleModel({
    userId,
    plate,
    isPrimary: count === 0,
  });
  return { moto: newMoto, isNew: true };
}

export async function executeSyncMotorcycleFromProfile(
  motorcycleModel: Model<GarageMotorcycleDocument>,
  usersService: UsersService,
  userId: string,
) {
  const user = await usersService.findById(userId);
  if (!user?.profile) return null;

  const motoProfile = user.profile["motocicleta"] as
    Record<string, unknown> | undefined;
  if (!motoProfile?.placaMoto) return null;

  const plate = extractPlateString(motoProfile.placaMoto).trim().toUpperCase();
  if (!plate) return null;

  const isLegend = isActiveLegendMember(user);
  const { moto, isNew } = await resolveProfileMotorcycle(
    motorcycleModel,
    userId,
    plate,
    isLegend,
  );
  if (!moto) return null;

  applyProfileSyncWithRuntGuard(moto, motoProfile, plate, isNew);
  await moto.save();

  return { success: true, isNew, motorcycle: moto };
}

async function findOrCreatePrimaryMotorcycle(
  motorcycleModel: Model<GarageMotorcycleDocument>,
  userId: string,
  plate: string,
  isLegend: boolean,
): Promise<GarageMotorcycleDocument> {
  let moto = await motorcycleModel.findOne({ userId, plate });
  if (moto) {
    moto.isPrimary = true;
    return moto;
  }

  // AUD-M08: Enforce Free (1) / Legend (10) motorcycle limits in syncPrimaryMotorcycle.
  const count =
    typeof motorcycleModel.countDocuments === "function"
      ? await motorcycleModel.countDocuments({ userId })
      : 0;
  if (!isLegend && count >= 1) {
    const existingPrimary =
      (await motorcycleModel.findOne({ userId, isPrimary: true })) ??
      (await motorcycleModel.findOne({ userId }));
    if (existingPrimary) {
      moto = existingPrimary;
      moto.plate = plate;
      moto.isPrimary = true;
    }
  } else if (isLegend && count >= 10) {
    throw new BadRequestException(
      "Has alcanzado el límite máximo de 10 motocicletas en tu garaje Legend.",
    );
  }

  moto ??= new motorcycleModel({
    userId,
    plate,
    isPrimary: true,
  });
  return moto;
}

interface SyncPrimaryMotorcycleParams {
  motorcycleModel: Model<GarageMotorcycleDocument>;
  userId: string;
  record: VerifikRuntVehicleRecord;
  motoProfile: Record<string, unknown>;
  cleanDocNumber: string;
  cleanDocType: string;
  runtVerified: boolean;
  isLegend: boolean;
}

async function syncPrimaryMotorcycle(
  params: SyncPrimaryMotorcycleParams,
): Promise<GarageMotorcycleDocument> {
  const {
    motorcycleModel,
    userId,
    record,
    motoProfile,
    cleanDocNumber,
    cleanDocType,
    runtVerified,
    isLegend,
  } = params;
  await motorcycleModel.updateMany(
    { userId, plate: { $ne: record.plate }, isPrimary: true },
    { $set: { isPrimary: false } },
  );

  const moto = await findOrCreatePrimaryMotorcycle(
    motorcycleModel,
    userId,
    record.plate,
    isLegend,
  );
  applyProfileFieldsToMotorcycle(moto, motoProfile);
  applyRuntSyncMetadata(
    moto,
    record,
    cleanDocNumber,
    cleanDocType,
    runtVerified,
  );
  await moto.save();
  return moto;
}

export async function executeVerifyAndSyncProfileMotorcycle(
  deps: ProfileSyncDeps,
  userId: string,
  dto: { plate: string; documentNumber?: string; documentType?: string },
) {
  const cleanPlate = (dto.plate || "")
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "");
  if (!VALID_RUNT_PLATE_PATTERN.test(cleanPlate)) {
    throw new BadRequestException(
      "La placa debe tener entre 5 y 9 caracteres alfanuméricos.",
    );
  }

  const user = await deps.usersService.findById(userId);
  if (!user) {
    throw new NotFoundException("Usuario no encontrado.");
  }
  if (!user.identityVerified) {
    throw new BadRequestException(
      "Debes verificar tu identidad antes de consultar y sincronizar tu motocicleta con el RUNT.",
    );
  }

  // Use the Licencia de Tránsito owner document when provided by the KYC-verified user,
  // defaulting to the user's own verified KYC document; ownershipVerified stays strictly
  // bound to a verified KYC match (H-03).
  const { cleanDocType, cleanDocNumber, hasExplicitOwnerDoc, matchesUserKyc } =
    resolveOwnerQueryDocument(user, dto);

  if (
    hasExplicitOwnerDoc &&
    (!RUNT_VEHICLE_ALLOWED_DOC_TYPES.has(cleanDocType) ||
      cleanDocNumber.length < 4)
  ) {
    throw new BadRequestException(
      "El documento del propietario para el RUNT debe ser CC, CE, PA o NIT con al menos 4 caracteres válidos.",
    );
  }

  const vehicleResult = await resolveRuntLookup(
    deps.verifikService,
    deps.throttle,
    userId,
    cleanPlate,
    cleanDocNumber,
    cleanDocType,
  );

  if (!vehicleResult.ok) {
    if (
      isVerifikUpstreamFailure(vehicleResult.reason) &&
      vehicleResult.message !== RUNT_OWNER_DOC_REQUIRED_MESSAGE
    ) {
      buildRuntUpstreamReporter(
        deps.throttle.securityAuditService,
        userId,
      )({
        plate: cleanPlate,
        reason: vehicleResult.reason,
        upstreamStatus: vehicleResult.upstreamStatus ?? null,
        upstreamCode: vehicleResult.upstreamCode ?? null,
        path: "/api/profile/motorcycle/verify",
      });
      throw new ServiceUnavailableException(
        vehicleResult.message ||
          "El servicio de verificación RUNT no está disponible en este momento.",
      );
    }
    throw new BadRequestException(
      vehicleResult.message ||
        "No se encontraron registros de la motocicleta en el RUNT oficial.",
    );
  }

  const record = vehicleResult.record;
  const runtVerified = vehicleResult.ownershipVerified === true;
  const ownershipVerified = runtVerified && matchesUserKyc;
  const profile = user.profile ?? {};
  const existingMoto =
    (profile["motocicleta"] as Record<string, unknown> | undefined) ?? {};

  const motoProfile = buildVerifiedMotoProfile(
    existingMoto,
    record,
    cleanDocNumber,
    cleanDocType,
    runtVerified,
    ownershipVerified,
  );

  // H-03: Persist via Mongoose document on UsersService (fixes .lean().save() runtime crash).
  const savedUser = await deps.usersService.saveProfileMotorcycleSection(
    userId,
    motoProfile,
  );

  const moto = await syncPrimaryMotorcycle({
    motorcycleModel: deps.motorcycleModel,
    userId,
    record,
    motoProfile,
    cleanDocNumber,
    cleanDocType,
    runtVerified,
    isLegend: isActiveLegendMember(user),
  });

  let message: string;
  if (ownershipVerified) {
    message = `¡Motocicleta verificada y sincronizada exitosamente con RUNT! ${record.brand ?? ""} ${record.modelLine ?? ""} (Placa: ${record.plate}). Titularidad confirmada con tu documento KYC y registrada como tu motocicleta principal en el Garaje.`;
  } else if (runtVerified) {
    message = `¡Motocicleta verificada y sincronizada con RUNT! ${record.brand ?? ""} ${record.modelLine ?? ""} (Placa: ${record.plate}). Validada con el documento de la Licencia de Tránsito (titular distinto a tu documento KYC).`;
  } else {
    message = `Motocicleta consultada en RUNT (${record.brand ?? ""} ${record.modelLine ?? ""}, Placa: ${record.plate}). No se confirmó coincidencia de titularidad con tu documento verificado.`;
  }

  return {
    ok: true,
    runtVerified,
    ownershipVerified,
    message,
    profile: savedUser.profile,
    completedSections: savedUser.completedSections,
    profileCompleted: savedUser.profileCompleted,
    motorcycle: moto,
  };
}
