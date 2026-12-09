import type { VerifikDocumentType } from "../verifik/verifik.service";

export type CheckOutcome =
  | "match"
  | "mismatch"
  | "auto_filled"
  | "not_provided"
  | "not_comparable"
  | "not_applicable";

export interface IdentityCheckResult {
  names: CheckOutcome;
  birthDate: CheckOutcome;
  gender: CheckOutcome;
  documentStatus: CheckOutcome;
}

export interface IdentityVerificationStatus {
  identityVerified: boolean;
  identityCertifiedFields?: string[];
  verifiedAt: string | null;
  document: {
    type: string;
    number: string;
    verifikType: VerifikDocumentType | null;
    requiresExpeditionDate: boolean;
  };
  verification: {
    documentType: string;
    documentNumber: string;
    fullName: string;
    dateOfBirth: string | null;
    gender: string | null;
    documentStatus: string | null;
    verifiedAt: string;
  } | null;
}

export interface DriverLicenseSummary {
  number?: string;
  category?: string;
  activeCategories?: string[];
  expiryDate?: string | null;
  expeditionDate?: string | null;
  authority?: string | null;
  restrictions?: string | null;
  status: string;
}

export interface IdentityVerifyResult {
  verified: boolean;
  message: string;
  checks?: IdentityCheckResult | null;
  autoFilledFields: string[];
  identityCertifiedFields?: string[];
  officialData: {
    fullName: string;
    firstName?: string | null;
    lastName?: string | null;
    dateOfBirth: string | null;
    gender: string | null;
    documentStatus: string | null;
    documentType?: string;
    documentNumber?: string;
    driverLicense?: DriverLicenseSummary | null;
  } | null;
  profile?: Record<string, unknown>;
  completedSections?: string[];
  profileCompleted?: boolean;
}

export interface DriverLicenseVerifyResult {
  ok: boolean;
  found: boolean;
  verified: boolean;
  status: string;
  message: string;
  license: DriverLicenseSummary | null;
  profile?: Record<string, unknown>;
  completedSections?: string[];
  profileCompleted?: boolean;
}
