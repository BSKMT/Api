import { BadRequestException, ConflictException, Logger } from "@nestjs/common";
import { UserDocument } from "../users/schemas/user.schema";
import {
  VerifikDocumentType,
  VerifikIdentityRecord,
  VerifikService,
} from "../verifik/verifik.service";
import { BirdContactService } from "../bird/bird-contact.service";
import { KvCacheService } from "../kv/kv-cache.service";
import { AuditSeverity } from "../common/audit/security-audit.service";
import { maskDocument } from "../common/utils/log-redact.util";
import { mapVerifikTypeToLabel } from "./identity-verification-matcher";
import type {
  IdentityCheckResult,
  IdentityVerifyResult,
} from "./identity-verification.types";
import { toIsoDate } from "./identity-verification-checks";
import { getCertifiedOptionalPersonalFields } from "../users/users-profile.helper";
import {
  applyOfficialPersonalData,
  buildIdentitySuccessMessage,
  queryAndApplyDriverLicense,
  updateProfileCompletion,
} from "./identity-verification-apply.helpers";
import type { RecordKycAuditFn } from "./identity-verification-license.helpers";

export function buildAlreadyVerifiedResult(params: {
  user: UserDocument;
  userId: string;
  documentNumber: string;
  verifikType: string;
  recordKycAudit: RecordKycAuditFn;
}): IdentityVerifyResult {
  const { user, userId, documentNumber, verifikType, recordKycAudit } = params;
  if (user.identityVerification?.documentNumber === documentNumber) {
    return {
      verified: true,
      message: "Tu identidad ya se encuentra verificada.",
      checks: null,
      autoFilledFields: [],
      identityCertifiedFields: getCertifiedOptionalPersonalFields(
        user.identityVerification,
        user.profile?.["datos-personales"],
      ),
      officialData: {
        fullName: user.identityVerification.fullName,
        dateOfBirth: user.identityVerification.dateOfBirth,
        gender: user.identityVerification.gender,
        documentStatus: user.identityVerification.documentStatus,
        documentType: user.identityVerification.documentType,
        documentNumber: user.identityVerification.documentNumber,
      },
      profile: user.profile,
      completedSections: user.completedSections,
      profileCompleted: user.profileCompleted,
    };
  }
  recordKycAudit(
    "IDENTITY_VERIFICATION_REVERIFY_BLOCKED",
    AuditSeverity.WARN,
    userId,
    documentNumber,
    { verifikType },
  );
  throw new ConflictException(
    "Tu cuenta ya cuenta con una identidad verificada para otro documento. Contacta a soporte para cualquier corrección.",
  );
}

export async function persistVerifiedIdentityRecord(params: {
  user: UserDocument;
  userId: string;
  declaredPersonal: Record<string, unknown>;
  record: VerifikIdentityRecord;
  verifikType: VerifikDocumentType;
  documentNumber: string;
  checks: IdentityCheckResult;
  verifikService: VerifikService;
  kvCache: KvCacheService;
  birdContactService?: BirdContactService;
  recordKycAudit: RecordKycAuditFn;
  logger: Logger;
}): Promise<IdentityVerifyResult> {
  const {
    user,
    userId,
    declaredPersonal,
    record,
    verifikType,
    documentNumber,
    checks,
    verifikService,
    kvCache,
    birdContactService,
    recordKycAudit,
    logger,
  } = params;

  const profile = user.profile ?? {};
  const {
    updated: updatedPersonal,
    filled: autoFilledFields,
    parsedNames,
  } = applyOfficialPersonalData(
    declaredPersonal,
    record,
    verifikType,
    documentNumber,
  );
  profile["datos-personales"] = updatedPersonal;

  const driverLicenseData = await queryAndApplyDriverLicense(
    verifikService,
    verifikType,
    documentNumber,
    parsedNames.primerApellido || undefined,
    profile,
    logger,
  );

  user.profile = profile;
  user.identityVerified = true;
  user.identityVerifiedAt = new Date();
  user.identityVerification = {
    documentType: verifikType,
    documentNumber: documentNumber,
    fullName:
      record.fullName ??
      [
        parsedNames.primerNombre,
        parsedNames.segundoNombre,
        parsedNames.primerApellido,
        parsedNames.segundoApellido,
      ]
        .filter(Boolean)
        .join(" "),
    firstName: [parsedNames.primerNombre, parsedNames.segundoNombre]
      .filter(Boolean)
      .join(" "),
    lastName: [parsedNames.primerApellido, parsedNames.segundoApellido]
      .filter(Boolean)
      .join(" "),
    dateOfBirth: record.dateOfBirth ? toIsoDate(record.dateOfBirth) : null,
    gender: record.gender,
    documentStatus: record.status,
    expirationDate: record.expirationDate,
    verifikId: record.verifikId,
    verifiedAt: user.identityVerifiedAt,
  };

  updateProfileCompletion(user);

  user.markModified("profile");
  try {
    await user.save();
  } catch (err: unknown) {
    const mongoCode = (err as { code?: number })?.code;
    if (mongoCode === 11000) {
      recordKycAudit(
        "IDENTITY_VERIFICATION_DUPLICATE_BLOCKED",
        AuditSeverity.WARN,
        userId,
        documentNumber,
        { verifikType, raceConditionCaught: true },
      );
      throw new BadRequestException(
        "Este número de documento ya se encuentra registrado y verificado por otro usuario.",
      );
    }
    throw err;
  }

  if (user.betterAuthId) {
    await kvCache.delete(`user:ba:${user.betterAuthId}`, true).catch(() => {});
  }
  birdContactService?.syncUser(user).catch(() => {});
  recordKycAudit(
    "IDENTITY_VERIFICATION_SUCCESS",
    AuditSeverity.INFO,
    userId,
    documentNumber,
    { verifikType },
  );

  logger.log(
    `Identity verified for user ${userId} doc ${maskDocument(documentNumber)} (${verifikType})`,
  );

  const identityCertifiedFields = getCertifiedOptionalPersonalFields(
    user.identityVerification,
    updatedPersonal,
  );

  return {
    verified: true,
    message: buildIdentitySuccessMessage(
      updatedPersonal,
      identityCertifiedFields,
    ),
    checks,
    autoFilledFields,
    identityCertifiedFields,
    officialData: {
      fullName: user.identityVerification.fullName,
      firstName: user.identityVerification.firstName,
      lastName: user.identityVerification.lastName,
      dateOfBirth: user.identityVerification.dateOfBirth,
      gender: record.gender,
      documentStatus: record.status,
      documentType: mapVerifikTypeToLabel(verifikType),
      documentNumber,
      driverLicense: driverLicenseData,
    },
    profile: user.profile,
    completedSections: user.completedSections,
    profileCompleted: user.profileCompleted,
  };
}
