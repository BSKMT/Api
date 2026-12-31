import {
  isVerifikAuthFailure,
  type VerifikFailureReason,
} from "../verifik/verifik-fetch.helper";
import {
  normalizeRuntDocumentType,
  normalizeRuntDocumentNumber,
} from "../verifik/verifik-runt.helpers";
import type { GarageMotorcycleDocument } from "./schemas/garage-motorcycle.schema";
import type { VerifyRuntDto } from "./dto/verify-runt.dto";

export const VALID_RUNT_PLATE_PATTERN = /^[A-Z0-9]{5,9}$/;

export function maskDocumentNumber(doc?: string): string {
  if (!doc) return "***";
  if (doc.length <= 4) return "***";
  return `${"*".repeat(doc.length - 4)}${doc.slice(-4)}`;
}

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

export function resolveOwnerQueryDocument(
  user: UserDocumentSource,
  dto?: { documentType?: string; documentNumber?: string },
): {
  cleanDocType: string;
  cleanDocNumber: string;
  hasExplicitOwnerDoc: boolean;
  matchesUserKyc: boolean;
} {
  const kycDocType = normalizeRuntDocumentType(
    user.identityVerification?.documentType,
  );
  const kycDocNumber = normalizeRuntDocumentNumber(
    kycDocType,
    user.identityVerification?.documentNumber,
  );

  if (dto?.documentNumber?.trim()) {
    const cleanDocType = normalizeRuntDocumentType(
      dto.documentType?.trim() || kycDocType,
    );
    const cleanDocNumber = normalizeRuntDocumentNumber(
      cleanDocType,
      dto.documentNumber,
    );
    return {
      cleanDocType,
      cleanDocNumber,
      hasExplicitOwnerDoc: true,
      matchesUserKyc: matchesVerifiedKycDocument(
        user,
        cleanDocType,
        cleanDocNumber,
      ),
    };
  }

  return {
    cleanDocType: kycDocType,
    cleanDocNumber: kycDocNumber,
    hasExplicitOwnerDoc: false,
    matchesUserKyc: Boolean(kycDocNumber),
  };
}
