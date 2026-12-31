import {
  BadRequestException,
  Logger,
  ServiceUnavailableException,
} from "@nestjs/common";
import { GarageMotorcycleDocument } from "./schemas/garage-motorcycle.schema";
import type { VerifyRuntDto } from "./dto/verify-runt.dto";
import {
  RUNT_OWNER_DOC_REQUIRED_MESSAGE,
  type VerifikService,
  type VerifikRuntVehicleRecord,
  type VerifikRuntLookupResult,
} from "../verifik/verifik.service";
import { RUNT_VEHICLE_ALLOWED_DOC_TYPES } from "../verifik/verifik-runt.helpers";
import { sanitizeForLog } from "../common/utils/log-redact.util";
import {
  extractUserPrimerApellido,
  isVerifikUpstreamFailure,
  matchesVerifiedKycDocument,
  resolveAuthenticatedDriverDocument,
  resolveUserDocumentForRunt,
  type RuntUpstreamErrorReporter,
  type UserDocumentSource,
} from "./garage-runt-document.helpers";
import {
  applyRuntSync,
  applyVerifikDiagnosticFields,
  buildVerifikExistingFallback,
} from "./garage-runt-sync-fields.helpers";

export type {
  RuntUpstreamErrorReporter,
  UserDocumentSource,
} from "./garage-runt-document.helpers";
export {
  isVerifikUpstreamFailure,
  extractUserPrimerApellido,
  resolveAuthenticatedDriverDocument,
  resolveUserDocumentForRunt,
  matchesVerifiedKycDocument,
} from "./garage-runt-document.helpers";
export {
  syncRuntSoat,
  syncRuntRtm,
  applyRuntSync,
} from "./garage-runt-sync-fields.helpers";

async function queryRuntForMotorcycle(
  verifikService: VerifikService,
  plate: string,
  documentType: string,
  documentNumber: string,
  canQueryOwnerBound: boolean,
): Promise<VerifikRuntLookupResult> {
  if (!canQueryOwnerBound) {
    return verifikService.verifyRuntVehicleByPlate(plate);
  }
  const primary = await verifikService.verifyRuntVehicle(
    documentType,
    documentNumber,
    plate,
  );
  // Only fall back to plate-only when primary RUNT endpoint is temporarily unavailable
  // (never on 404 not_found — avoids double-billing per Verifik Billing Policy §1.2).
  if (!primary.ok && primary.reason === "unavailable") {
    const plateResult = await verifikService.verifyRuntVehicleByPlate(plate);
    if (plateResult.ok) {
      return plateResult;
    }
  }
  return primary;
}

function throwVerifyRuntFailure(
  runtResult: Extract<VerifikRuntLookupResult, { ok: false }>,
  canQueryOwnerBound: boolean,
  plate: string,
  userId: string,
  logger: Logger,
  onUpstreamError?: RuntUpstreamErrorReporter,
): never {
  if (!canQueryOwnerBound && runtResult.reason === "forbidden") {
    throw new BadRequestException(
      `Error al consultar el RUNT oficial: ${RUNT_OWNER_DOC_REQUIRED_MESSAGE}`,
    );
  }
  logger.warn(
    `Verifik RUNT lookup failed for moto ${sanitizeForLog(plate)} (user ${userId}): ${sanitizeForLog(runtResult.message)}`,
  );
  if (isVerifikUpstreamFailure(runtResult.reason)) {
    onUpstreamError?.({
      plate,
      reason: runtResult.reason,
      upstreamStatus: runtResult.upstreamStatus ?? null,
      upstreamCode: runtResult.upstreamCode ?? null,
      path: "/api/garage/motorcycles/:id/verify-runt",
    });
    throw new ServiceUnavailableException(runtResult.message);
  }
  throw new BadRequestException(
    `Error al consultar el RUNT oficial: ${runtResult.message}`,
  );
}

export async function executeVerifyMotorcycleWithRunt(
  verifikService: VerifikService,
  user: UserDocumentSource,
  moto: GarageMotorcycleDocument,
  dto: VerifyRuntDto | undefined,
  userId: string,
  logger: Logger,
  onUpstreamError?: RuntUpstreamErrorReporter,
) {
  const { documentType, documentNumber } = resolveUserDocumentForRunt(
    user,
    dto,
    moto,
  );

  if (!verifikService.isConfigured()) {
    throw new ServiceUnavailableException(
      "El servicio de verificación RUNT no está disponible en este momento.",
    );
  }

  const canQueryOwnerBound =
    Boolean(documentNumber) && RUNT_VEHICLE_ALLOWED_DOC_TYPES.has(documentType);
  const runtResult = await queryRuntForMotorcycle(
    verifikService,
    moto.plate,
    documentType,
    documentNumber,
    canQueryOwnerBound,
  );

  if (!runtResult.ok) {
    throwVerifyRuntFailure(
      runtResult,
      canQueryOwnerBound,
      moto.plate,
      userId,
      logger,
      onUpstreamError,
    );
  }

  const runtRecord = runtResult.record;
  const runtMatchedWithDoc = runtResult.ownershipVerified === true;
  const ownershipVerified =
    runtMatchedWithDoc &&
    matchesVerifiedKycDocument(user, documentType, documentNumber);
  const syncResult = applyRuntSync(
    moto,
    runtRecord,
    documentNumber,
    runtMatchedWithDoc,
    documentType,
  );
  await moto.save();

  logger.log(
    `Motorcycle ${sanitizeForLog(moto.plate)} RUNT sync complete (runtVerified=${runtMatchedWithDoc}, ownershipVerified=${ownershipVerified})`,
  );

  return {
    success: true,
    verified: runtMatchedWithDoc,
    ownershipVerified,
    plate: moto.plate,
    verifiedAt: runtMatchedWithDoc ? moto.runtVerifiedAt : null,
    runtRecord,
    updatedFields: syncResult.updatedFields,
    discrepancies: syncResult.discrepancies,
    motorcycle: moto,
  };
}

async function ensureMotorcycleRuntVerified(
  verifikService: VerifikService,
  moto: GarageMotorcycleDocument,
  docType: string,
  docNum: string,
  onUpstreamError?: RuntUpstreamErrorReporter,
): Promise<{
  record: VerifikRuntVehicleRecord;
  ownershipVerified: boolean;
} | null> {
  if (moto.isRuntVerified) return null;

  if (!verifikService.isConfigured()) {
    throw new ServiceUnavailableException(
      "El servicio de verificación RUNT no está disponible en este momento.",
    );
  }

  const canQueryOwnerBound =
    Boolean(docNum) && RUNT_VEHICLE_ALLOWED_DOC_TYPES.has(docType);
  if (!canQueryOwnerBound) {
    throw new BadRequestException(RUNT_OWNER_DOC_REQUIRED_MESSAGE);
  }
  const runtCheck = await verifikService.verifyRuntVehicle(
    docType,
    docNum,
    moto.plate,
  );
  if (!runtCheck.ok) {
    if (isVerifikUpstreamFailure(runtCheck.reason)) {
      onUpstreamError?.({
        plate: moto.plate,
        reason: runtCheck.reason,
        upstreamStatus: runtCheck.upstreamStatus ?? null,
        upstreamCode: runtCheck.upstreamCode ?? null,
        path: "/api/garage/motorcycles/:id/sync",
      });
      throw new ServiceUnavailableException(runtCheck.message);
    }
    throw new BadRequestException(runtCheck.message);
  }
  if (!runtCheck.ownershipVerified) {
    throw new BadRequestException(
      "Debes confirmar la motocicleta en el RUNT con el documento del propietario antes de ejecutar el diagnóstico completo.",
    );
  }
  applyRuntSync(moto, runtCheck.record, docNum, true, docType);
  return { record: runtCheck.record, ownershipVerified: true };
}

export async function executeSyncMotorcycleWithVerifik(
  verifikService: VerifikService,
  user: UserDocumentSource,
  moto: GarageMotorcycleDocument,
  dto: VerifyRuntDto | undefined,
  userId: string,
  logger: Logger,
  onUpstreamError?: RuntUpstreamErrorReporter,
) {
  if (!verifikService.isConfigured()) {
    throw new ServiceUnavailableException(
      "El servicio de verificación RUNT no está disponible en este momento.",
    );
  }

  let docType = "CC";
  let docNum: string;
  try {
    const res = resolveUserDocumentForRunt(user, dto, moto);
    docType = res.documentType;
    docNum = res.documentNumber;
  } catch {
    docNum = moto.runtDocumentHolder || "";
  }

  // AUD-H06 + VFK-03: Gate secondary paid Verifik diagnostic calls on verified RUNT match
  // and reuse the freshly fetched RUNT record to prevent duplicate RUNT billing on first sync.
  const preverifiedVehicle = await ensureMotorcycleRuntVerified(
    verifikService,
    moto,
    docType,
    docNum,
    onUpstreamError,
  );

  const existingFallback = buildVerifikExistingFallback(moto);
  const authenticatedDriverDoc = resolveAuthenticatedDriverDocument(user);

  const diagnostic = await verifikService.getFullVehicleDiagnostic(
    {
      plate: moto.plate,
      fallbackRecord: existingFallback,
      preverifiedVehicle: preverifiedVehicle ?? undefined,
    },
    docNum || undefined,
    docType,
    existingFallback,
    extractUserPrimerApellido(user),
    authenticatedDriverDoc,
  );

  let updatedFields: string[] = [];
  let discrepancies: string[] = [];

  if (diagnostic.runtUnavailable) {
    logger.warn(
      `Motorcycle ${sanitizeForLog(moto.plate)} synced with partial data (RUNT offline: ${sanitizeForLog(diagnostic.runtMessage ?? "")})`,
    );
  } else {
    const syncRes = applyRuntSync(
      moto,
      diagnostic.vehicle,
      docNum || moto.runtDocumentHolder || "",
      Boolean(diagnostic.ownershipVerified),
      docType,
    );
    updatedFields = syncRes.updatedFields;
    discrepancies = syncRes.discrepancies;
  }

  applyVerifikDiagnosticFields(moto, diagnostic);
  await moto.save();

  logger.log(
    `Full Verifik diagnostic synced for moto ${sanitizeForLog(moto.plate)} (user ${userId}) [RUNT: ${
      diagnostic.runtUnavailable ? "OFFLINE" : "OK"
    }]`,
  );

  return {
    success: true,
    diagnostic,
    motorcycle: moto,
    runtUnavailable: Boolean(diagnostic.runtUnavailable),
    runtMessage: diagnostic.runtMessage,
    updatedFields,
    discrepancies,
  };
}
