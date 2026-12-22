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
import {
  isVerifikAuthFailure,
  type VerifikFailureReason,
} from "../verifik/verifik-fetch.helper";
import {
  normalizeRuntDocumentType,
  normalizeRuntDocumentNumber,
  RUNT_VEHICLE_ALLOWED_DOC_TYPES,
} from "../verifik/verifik-runt.helpers";
import { sanitizeForLog } from "../common/utils/log-redact.util";

export type RuntUpstreamErrorReporter = (meta: {
  plate: string;
  reason: VerifikFailureReason;
  upstreamStatus?: number | null;
  upstreamCode?: string | null;
  path: string;
}) => void;

export function isVerifikUpstreamFailure(
  reason: VerifikFailureReason,
): boolean {
  return reason === "unavailable" || isVerifikAuthFailure(reason);
}

export interface UserDocumentSource {
  identityVerification?: {
    documentType?: string;
    documentNumber?: string;
    lastName?: string | null;
  } | null;
  profile?: Record<string, unknown>;
}

export function extractUserPrimerApellido(
  user: UserDocumentSource,
): string | undefined {
  const personal = user.profile?.["datos-personales"] as
    Record<string, unknown> | undefined;
  const fromProfile =
    typeof personal?.primerApellido === "string"
      ? personal.primerApellido.trim()
      : "";
  if (fromProfile.length >= 2) return fromProfile;

  const fromKyc = (user.identityVerification?.lastName ?? "")
    .trim()
    .split(/\s+/)[0];
  return fromKyc && fromKyc.length >= 2 ? fromKyc : undefined;
}

/**
 * Resolves EXCLUSIVELY the authenticated member's own identity document for driver-license
 * lookups (`getDriverLicense`). NEVER falls back to `moto.runtDocumentHolder` or `dto`,
 * because the member riding the bike may not be its registered RUNT owner.
 */
export function resolveAuthenticatedDriverDocument(
  user: UserDocumentSource,
): { documentType: string; documentNumber: string } | null {
  const verified = user.identityVerification;
  if (verified?.documentNumber?.trim()) {
    const docType = normalizeRuntDocumentType(verified.documentType);
    const docNum = normalizeRuntDocumentNumber(
      docType,
      verified.documentNumber,
    );
    if (docNum) {
      return { documentType: docType, documentNumber: docNum };
    }
  }

  const personal = user.profile?.["datos-personales"] as
    Record<string, unknown> | undefined;
  const rawNum =
    typeof personal?.numeroDocumento === "string"
      ? personal.numeroDocumento.trim()
      : "";
  if (rawNum) {
    const rawType =
      typeof personal?.tipoDocumento === "string"
        ? personal.tipoDocumento
        : "CC";
    const docType = normalizeRuntDocumentType(rawType);
    const docNum = normalizeRuntDocumentNumber(docType, rawNum);
    if (docNum) {
      return { documentType: docType, documentNumber: docNum };
    }
  }

  return null;
}

export function resolveUserDocumentForRunt(
  user: UserDocumentSource,
  dto?: VerifyRuntDto,
  moto?: GarageMotorcycleDocument,
): { documentType: string; documentNumber: string } {
  // 1. Explicitly provided in DTO
  if (dto?.documentNumber?.trim()) {
    const docType = normalizeRuntDocumentType(dto.documentType);
    return {
      documentType: docType,
      documentNumber: normalizeRuntDocumentNumber(docType, dto.documentNumber),
    };
  }

  // 2. Owner document saved on the motorcycle (Licencia de Tránsito)
  if (moto?.runtDocumentHolder?.trim()) {
    const docType = normalizeRuntDocumentType(moto.runtDocumentType);
    return {
      documentType: docType,
      documentNumber: normalizeRuntDocumentNumber(
        docType,
        moto.runtDocumentHolder,
      ),
    };
  }

  // 3. User's officially verified identity (if user is the owner)
  const verified = user.identityVerification;
  if (verified?.documentNumber?.trim()) {
    const docType = normalizeRuntDocumentType(verified.documentType);
    return {
      documentType: docType,
      documentNumber: normalizeRuntDocumentNumber(
        docType,
        verified.documentNumber,
      ),
    };
  }

  // 4. User's personal profile document
  const personal = user.profile?.["datos-personales"] as
    Record<string, unknown> | undefined;
  const num = personal?.numeroDocumento;
  const tipo = personal?.tipoDocumento;

  if (typeof num === "string" && num.trim()) {
    const docType = normalizeRuntDocumentType(
      typeof tipo === "string" ? tipo : "CC",
    );
    return {
      documentType: docType,
      documentNumber: normalizeRuntDocumentNumber(docType, num),
    };
  }

  // 5. Default fallback (plate-only search will take over)
  return {
    documentType: "CC",
    documentNumber: "",
  };
}

export function matchesVerifiedKycDocument(
  user: UserDocumentSource,
  documentType: string,
  documentNumber: string,
): boolean {
  const kycRaw = user.identityVerification?.documentNumber?.trim();
  if (!kycRaw || !documentNumber) {
    return false;
  }
  const kycType = normalizeRuntDocumentType(
    user.identityVerification?.documentType,
  );
  const kycNumber = normalizeRuntDocumentNumber(kycType, kycRaw);
  const queryType = normalizeRuntDocumentType(documentType);
  const queryNumber = normalizeRuntDocumentNumber(queryType, documentNumber);
  return (
    Boolean(kycNumber) && queryType === kycType && queryNumber === kycNumber
  );
}

export function syncRuntSoat(
  moto: GarageMotorcycleDocument,
  soat: VerifikRuntVehicleRecord["soat"],
  updatedFields: string[],
  discrepancies: string[],
): void {
  if (soat?.expiryDate) {
    const newDate = new Date(soat.expiryDate);
    if (!Number.isNaN(newDate.getTime())) {
      if (
        moto.soatExpiryDate &&
        moto.soatExpiryDate.toISOString().slice(0, 10) !==
          newDate.toISOString().slice(0, 10)
      ) {
        discrepancies.push(
          `Fecha SOAT previa (${moto.soatExpiryDate.toISOString().slice(0, 10)}) actualizada con RUNT (${newDate.toISOString().slice(0, 10)})`,
        );
      }
      moto.soatExpiryDate = newDate;
      updatedFields.push("soatExpiryDate");
    }
  }
  if (soat?.insuranceCompany) {
    moto.insuranceCompany = soat.insuranceCompany;
    updatedFields.push("insuranceCompany");
  }
  if (soat?.policyNumber) {
    moto.policyNumber = soat.policyNumber;
    updatedFields.push("policyNumber");
  }
  if (soat?.status) {
    moto.runtSoatStatus = soat.status;
  } else if (soat === null) {
    moto.runtSoatStatus = null;
  }
}

export function syncRuntRtm(
  moto: GarageMotorcycleDocument,
  rtm: VerifikRuntVehicleRecord["rtm"],
  updatedFields: string[],
  discrepancies: string[],
): void {
  if (rtm?.expiryDate) {
    const newDate = new Date(rtm.expiryDate);
    if (!Number.isNaN(newDate.getTime())) {
      if (
        moto.rtmExpiryDate &&
        moto.rtmExpiryDate.toISOString().slice(0, 10) !==
          newDate.toISOString().slice(0, 10)
      ) {
        discrepancies.push(
          `Fecha RTM previa (${moto.rtmExpiryDate.toISOString().slice(0, 10)}) actualizada con RUNT (${newDate.toISOString().slice(0, 10)})`,
        );
      }
      moto.rtmExpiryDate = newDate;
      updatedFields.push("rtmExpiryDate");
    }
  }
  if (rtm?.cdaName) {
    moto.runtCdaName = rtm.cdaName;
    updatedFields.push("runtCdaName");
  }
  if (rtm?.status) {
    moto.runtRtmStatus = rtm.status;
  } else if (rtm === null) {
    moto.runtRtmStatus = null;
  }
}

export function applyRuntSync(
  moto: GarageMotorcycleDocument,
  runtRecord: VerifikRuntVehicleRecord,
  documentNumber: string,
  runtDocumentMatched: boolean,
  documentType?: string,
): { updatedFields: string[]; discrepancies: string[] } {
  const updatedFields: string[] = [];
  const discrepancies: string[] = [];

  syncRuntSoat(moto, runtRecord.soat, updatedFields, discrepancies);
  syncRuntRtm(moto, runtRecord.rtm, updatedFields, discrepancies);

  if (!moto.vinOrEngineNumber && runtRecord.vinOrChassis) {
    moto.vinOrEngineNumber = runtRecord.vinOrChassis;
    updatedFields.push("vinOrEngineNumber");
  }
  if (
    runtRecord.vinOrChassis &&
    moto.chassisNumber !== runtRecord.vinOrChassis
  ) {
    moto.chassisNumber = runtRecord.vinOrChassis;
    updatedFields.push("chassisNumber");
  }
  if (
    runtRecord.engineNumber &&
    moto.engineNumber !== runtRecord.engineNumber
  ) {
    moto.engineNumber = runtRecord.engineNumber;
    updatedFields.push("engineNumber");
  }
  if (
    (!moto.displacementCc || moto.displacementCc === 250) &&
    runtRecord.displacementCc
  ) {
    moto.displacementCc = runtRecord.displacementCc;
    updatedFields.push("displacementCc");
  }

  // H-03: Only mark motorcycle as RUNT verified when document+plate matched (never plate-only).
  if (runtDocumentMatched) {
    moto.isRuntVerified = true;
    moto.runtVerifiedAt = new Date();
    if (documentNumber) {
      moto.runtDocumentHolder = documentNumber;
    }
    if (documentType) {
      moto.runtDocumentType = normalizeRuntDocumentType(documentType);
    }
  }

  return { updatedFields, discrepancies };
}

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

function buildVerifikExistingFallback(
  moto: GarageMotorcycleDocument,
): Partial<VerifikRuntVehicleRecord> {
  return {
    plate: moto.plate,
    brand: moto.brand,
    modelLine: moto.modelLine,
    year: moto.year,
    displacementCc: moto.displacementCc,
    color: moto.color,
    vinOrChassis: moto.vinOrEngineNumber,
    classType: moto.motorcycleType,
    soat: moto.soatExpiryDate
      ? {
          status: moto.runtSoatStatus ?? null,
          policyNumber: moto.policyNumber || null,
          insuranceCompany: moto.insuranceCompany || null,
          startDate: null,
          expiryDate: moto.soatExpiryDate.toISOString().slice(0, 10),
        }
      : null,
    rtm: moto.rtmExpiryDate
      ? {
          status: moto.runtRtmStatus ?? null,
          certificateNumber: null,
          cdaName: moto.runtCdaName || null,
          expeditionDate: null,
          expiryDate: moto.rtmExpiryDate.toISOString().slice(0, 10),
        }
      : null,
  };
}

function applyDiagnosticLicenseExpiry(
  moto: GarageMotorcycleDocument,
  license?: { status?: string | null; expiryDate?: string | null } | null,
): void {
  if (!license) return;
  if (license.status === "NO_REGISTRA") {
    moto.licenseExpiryDate = null;
    return;
  }
  if (license.status === "DESCONOCIDO" || !license.expiryDate) {
    return;
  }
  const parsedLicExpiry = new Date(license.expiryDate);
  if (!Number.isNaN(parsedLicExpiry.getTime())) {
    moto.licenseExpiryDate = parsedLicExpiry;
  }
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

  moto.fasecoldaCode = diagnostic.valuation.fasecoldaCode ?? moto.fasecoldaCode;
  moto.fasecoldaValue =
    diagnostic.valuation.fasecoldaValue ?? moto.fasecoldaValue;
  moto.sibgaValuation =
    diagnostic.valuation.sibgaValuation ?? moto.sibgaValuation;
  if (diagnostic.valuation.details) {
    moto.valuationDetails = diagnostic.valuation.details as unknown as Record<
      string,
      unknown
    >;
  }
  if (diagnostic.fines.status !== "DESCONOCIDO") {
    moto.finesCount = diagnostic.fines.totalFines;
    moto.finesTotalAmount = diagnostic.fines.totalAmount;
    moto.finesStatus = diagnostic.fines.status ?? null;
    moto.finesLastCheckedAt = new Date(diagnostic.fines.lastCheckedAt);
    moto.finesDetails = diagnostic.fines.fines as unknown as Record<
      string,
      unknown
    >[];
  } else if (!moto.finesStatus) {
    moto.finesStatus = "DESCONOCIDO";
  }
  if (diagnostic.taxes.status !== "DESCONOCIDO") {
    moto.taxesStatus = diagnostic.taxes.status;
    moto.taxesPendingYears = diagnostic.taxes.pendingYears;
  } else if (!moto.taxesStatus) {
    moto.taxesStatus = "DESCONOCIDO";
  }
  if (diagnostic.sinister.status !== "DESCONOCIDO") {
    moto.sinisterCount = diagnostic.sinister.sinisterCount;
    moto.sinisterStatus = diagnostic.sinister.status;
    moto.sinisterDetails = diagnostic.sinister.records;
  } else if (!moto.sinisterStatus) {
    moto.sinisterStatus = "DESCONOCIDO";
  }
  applyDiagnosticLicenseExpiry(moto, diagnostic.license);
  moto.picoYPlacaRestrictedToday = diagnostic.picoYPlaca.hasRestrictionToday;
  moto.fullDiagnosticLastSyncedAt = new Date();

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
