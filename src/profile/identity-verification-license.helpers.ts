import {
  BadRequestException,
  ServiceUnavailableException,
} from "@nestjs/common";
import { Model } from "mongoose";
import { UserDocument } from "../users/schemas/user.schema";
import {
  VerifikDriverLicenseRecord,
  VerifikService,
} from "../verifik/verifik.service";
import {
  normalizeRuntDocumentNumber,
  normalizeRuntDocumentType,
} from "../verifik/verifik-runt.helpers";
import { AuditSeverity } from "../common/audit/security-audit.service";
import {
  REQUIRES_EXPEDITION_DATE,
  mapDocumentType,
} from "./identity-verification-matcher";
import type {
  DriverLicenseVerifyResult,
  IdentityVerificationStatus,
} from "./identity-verification.types";
import { IdentityAttemptThrottle } from "./identity-verification.helpers";
import { KvCacheService } from "../kv/kv-cache.service";
import { getCertifiedOptionalPersonalFields } from "../users/users-profile.helper";
import {
  applyDriverLicenseRecordToProfile,
  updateProfileCompletion,
} from "./identity-verification-apply.helpers";

export type RecordKycAuditFn = (
  eventType: string,
  severity: AuditSeverity,
  userId: string,
  documentNumber: string,
  details?: Record<string, unknown>,
  path?: string,
  statusCode?: number,
) => void;

export async function fetchIdentityVerificationStatus(
  userModel: Model<UserDocument>,
  userId: string,
): Promise<IdentityVerificationStatus> {
  const user = await userModel.findById(userId).lean();
  if (!user) {
    throw new BadRequestException("Usuario no encontrado");
  }

  const personal = user.profile?.["datos-personales"] ?? {};
  const rawType =
    typeof personal.tipoDocumento === "string" ? personal.tipoDocumento : "";
  const rawNumber =
    typeof personal.numeroDocumento === "string"
      ? personal.numeroDocumento
      : "";
  const verifikType = mapDocumentType(rawType);

  const record = user.identityVerification ?? null;

  return {
    identityVerified: user.identityVerified ?? false,
    identityCertifiedFields: getCertifiedOptionalPersonalFields(
      record,
      personal,
    ),
    verifiedAt: user.identityVerifiedAt
      ? user.identityVerifiedAt.toISOString()
      : null,
    document: {
      type: rawType,
      number: rawNumber,
      verifikType,
      requiresExpeditionDate: verifikType
        ? REQUIRES_EXPEDITION_DATE[verifikType]
        : false,
    },
    verification: record
      ? {
          documentType: record.documentType,
          documentNumber: record.documentNumber,
          fullName: record.fullName,
          dateOfBirth: record.dateOfBirth,
          gender: record.gender,
          documentStatus: record.documentStatus,
          verifiedAt: record.verifiedAt.toISOString(),
        }
      : null,
  };
}

export async function executeVerifyDriverLicense(params: {
  userModel: Model<UserDocument>;
  verifikService: VerifikService;
  kvCache: KvCacheService;
  licenseThrottle: IdentityAttemptThrottle;
  recordKycAudit: RecordKycAuditFn;
  userId: string;
}): Promise<DriverLicenseVerifyResult> {
  const {
    userModel,
    verifikService,
    kvCache,
    licenseThrottle,
    recordKycAudit,
    userId,
  } = params;

  if (!verifikService.isConfigured()) {
    throw new ServiceUnavailableException(
      "La consulta de licencia de conducción en el RUNT no está disponible en este momento.",
    );
  }

  const user = await userModel.findById(userId);
  if (!user) {
    throw new BadRequestException("Usuario no encontrado.");
  }

  if (!user.identityVerified || !user.identityVerification?.documentNumber) {
    throw new BadRequestException(
      "Debes verificar primero tu documento de identidad en Datos Personales para consultar tu licencia de conducción en el RUNT.",
    );
  }

  const docType = normalizeRuntDocumentType(
    user.identityVerification.documentType,
  );
  const docNumber = normalizeRuntDocumentNumber(
    docType,
    user.identityVerification.documentNumber,
  );
  const personal = user.profile?.["datos-personales"] ?? {};
  const rawProfileSurname =
    typeof personal.primerApellido === "string"
      ? personal.primerApellido.trim()
      : "";
  const rawKycSurname = (user.identityVerification.lastName ?? "")
    .trim()
    .split(/\s+/)[0];
  const primerApellido =
    (rawProfileSurname.length >= 2 ? rawProfileSurname : rawKycSurname) ||
    undefined;

  const throttleKey = `license:${userId}`;
  await licenseThrottle.enforce(throttleKey);
  await licenseThrottle.acquireInFlight(throttleKey);

  let lic: VerifikDriverLicenseRecord;
  let shouldCountLicenseAttempt = false;
  try {
    lic = await verifikService.getDriverLicense(
      docType,
      docNumber,
      primerApellido,
    );
    shouldCountLicenseAttempt = lic.status !== "DESCONOCIDO";
  } finally {
    if (shouldCountLicenseAttempt) {
      await licenseThrottle.record(throttleKey);
    }
    await licenseThrottle.releaseInFlight(throttleKey);
  }

  if (lic.status === "DESCONOCIDO") {
    throw new ServiceUnavailableException(
      "La consulta de licencia de conducción en el RUNT no está disponible en este momento. Intenta de nuevo en unos minutos.",
    );
  }

  const profile = user.profile ?? {};
  const applied = applyDriverLicenseRecordToProfile(lic, docNumber, profile);
  user.profile = profile;
  updateProfileCompletion(user);
  user.markModified("profile");
  await user.save();

  if (user.betterAuthId) {
    await kvCache.delete(`user:ba:${user.betterAuthId}`, true).catch(() => {});
  }

  const found = lic.status !== "NO_REGISTRA";
  recordKycAudit(
    found
      ? "DRIVER_LICENSE_VERIFICATION_SUCCESS"
      : "DRIVER_LICENSE_NOT_REGISTERED",
    AuditSeverity.INFO,
    userId,
    docNumber,
    { docType, status: lic.status, category: applied?.category ?? null },
    "/api/profile/driver-license/verify",
  );

  const message = found
    ? `Licencia de conducción verificada en el RUNT (${applied?.category || "Registrada"} • Estado: ${lic.status}). Los datos oficiales quedan protegidos.`
    : "No se encontró licencia de conducción registrada en el RUNT para tu documento de identidad.";

  return {
    ok: true,
    found,
    verified: found,
    status: lic.status,
    message,
    license: applied,
    profile: user.profile,
    completedSections: user.completedSections,
    profileCompleted: user.profileCompleted,
  };
}
