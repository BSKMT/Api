export type VerifikFailureReason =
  "unavailable" | "unauthorized" | "forbidden" | "not_found" | "invalid_input";

export interface VerifikFailureDetails {
  ok: false;
  reason: VerifikFailureReason;
  message: string;
  /** Internal HTTP status from Verifik (for server logging/audit only, never sent to clients). */
  upstreamStatus?: number;
  /** Sanitized upstream error code/summary (for server logging/audit only, never sent to clients). */
  upstreamCode?: string;
  /** Whether a safe fallback endpoint (e.g. standard /v2/co/cedula) may be attempted. */
  canFallback?: boolean;
}

export interface VerifikIdentityRecord {
  documentType: string;
  documentNumber: string;
  firstName: string | null;
  lastName: string | null;
  fullName: string | null;
  arrayName: string[];
  dateOfBirth: string | null;
  gender: string | null;
  isAlive: boolean | null;
  expeditionDate: string | null;
  expeditionPlace: {
    municipio: string | null;
    departamento: string | null;
  } | null;
  status: string | null;
  expirationDate: string | null;
  verifikId: string | null;
}

export type VerifikLookupResult =
  { ok: true; record: VerifikIdentityRecord } | VerifikFailureDetails;

export interface VerifikSoatRecord {
  status: string | null;
  policyNumber: string | null;
  insuranceCompany: string | null;
  startDate: string | null;
  expiryDate: string | null;
}

export interface VerifikRtmRecord {
  status: string | null;
  certificateNumber: string | null;
  cdaName: string | null;
  expeditionDate: string | null;
  expiryDate: string | null;
}

export interface VerifikRuntVehicleRecord {
  plate: string;
  brand: string | null;
  modelLine: string | null;
  year: number | null;
  displacementCc: number | null;
  color: string | null;
  serviceType: string | null;
  classType: string | null;
  engineNumber: string | null;
  vinOrChassis: string | null;
  soat: VerifikSoatRecord | null;
  rtm: VerifikRtmRecord | null;
  verifikId: string | null;
}

export type VerifikRuntLookupResult =
  | {
      ok: true;
      record: VerifikRuntVehicleRecord;
      /** True ONLY when Verifik matched both documentNumber + plate on an owner-bound endpoint. */
      ownershipVerified: boolean;
    }
  | VerifikFailureDetails;

export interface VerifikFinesItem {
  id?: string;
  infractionCode?: string;
  description?: string;
  amount: number;
  date?: string;
  status?: string;
  authority?: string;
  plate?: string;
}

export interface VerifikFinesRecord {
  hasFines: boolean;
  totalFines: number;
  totalAmount: number;
  fines: VerifikFinesItem[];
  lastCheckedAt: string;
  status?: "VERIFICADO" | "PARCIAL" | "DESCONOCIDO";
  message?: string;
}

export interface VerifikTaxesRecord {
  plate: string;
  status: "AL_DIA" | "PENDIENTE" | "EXENTO" | "DESCONOCIDO";
  pendingYears: string[];
  totalAmount: number;
  lastPaymentDate?: string | null;
  message?: string;
}

export interface VerifikValuationModelValue {
  model: number;
  commercialValue: number;
  condition?: string | null;
}

export interface VerifikValuationFasecoldaInfo {
  code?: string | null;
  homoloCode?: string | null;
  referenceName?: string | null;
  brand?: string | null;
  typology?: string | null;
  category?: string | null;
  vehicleClass?: string | null;
  bcppValue?: number | null;
  matchConfidence?: number | null;
  matchSource?: string | null;
  country?: string | null;
  imported?: boolean | null;
  service?: string | null;
  cylinderCapacity?: string | null;
  powerHp?: number | null;
  weightKg?: number | null;
  brakes?: string | null;
  hasAbs?: boolean | null;
  fuel?: string | null;
  fuelSystem?: string | null;
  gearboxType?: string | null;
  transmission?: string | null;
  traction?: string | null;
  rearSuspension?: string | null;
  headlightsType?: string | null;
  tachometer?: string | null;
  passengers?: string | null;
  penalties?: string[];
}

export interface VerifikValuationAlternative {
  brand: string;
  line: string;
  vehicleClass?: string | null;
  score: number;
}

export interface VerifikValuationMatchedInfo {
  vehicleType?: string | null;
  vehicleClass?: string | null;
  brand?: string | null;
  line?: string | null;
  cylinderCapacity?: string | null;
  score?: number | null;
}

export interface VerifikValuationConfidence {
  overall?: string | null;
  brandScore?: number | null;
  lineScore?: number | null;
  vehicleClassScore?: number | null;
}

export interface VerifikValuationRuntSource {
  brand?: string | null;
  line?: string | null;
  model?: string | null;
  displacementCc?: string | null;
  vehicleClass?: string | null;
  bodyType?: string | null;
  fuelType?: string | null;
  serviceType?: string | null;
  seatedPassengers?: string | null;
  loadCapacity?: string | null;
}

export interface VerifikValuationDetails {
  source?: string | null;
  period?: number | null;
  modelYear?: number | null;
  avalId?: string | null;
  marketMin?: number | null;
  marketMax?: number | null;
  matched?: VerifikValuationMatchedInfo | null;
  confidence?: VerifikValuationConfidence | null;
  needsReview?: boolean;
  reviewReason?: string | null;
  valuesByModel?: VerifikValuationModelValue[];
  fasecoldaValuesByModel?: VerifikValuationModelValue[];
  alternatives?: VerifikValuationAlternative[];
  certificateUrl?: string | null;
  runtSource?: VerifikValuationRuntSource | null;
  fasecolda?: VerifikValuationFasecoldaInfo | null;
}

export interface VerifikValuationRecord {
  plate?: string;
  fasecoldaCode?: string | null;
  fasecoldaValue?: number | null;
  sibgaValuation?: number | null;
  marketMin?: number | null;
  marketMax?: number | null;
  currency: string;
  lastUpdatedYear?: number | null;
  status?: "VERIFICADO" | "PARCIAL" | "DESCONOCIDO";
  details?: VerifikValuationDetails | null;
}

export interface VerifikSinisterRecord {
  plate: string;
  hasSinister: boolean;
  sinisterCount: number;
  records: Array<{
    date?: string;
    type?: string;
    severity?: string;
    amount?: number;
    description?: string;
  }>;
  status: "LIMPIO" | "CON_HISTORIAL" | "DESCONOCIDO";
  message?: string;
}

export interface VerifikPicoYPlacaRecord {
  plate: string;
  hasRestrictionToday: boolean;
  restrictionHours?: string | null;
  city: string;
  nextRestrictionDate?: string | null;
  message: string;
}

export interface VerifikDriverLicenseCategory {
  category: string;
  validUntil?: string | null;
  expeditionDate?: string | null;
  status?: string;
  licenceNumber?: string | null;
  authority?: string | null;
  restrictions?: string | null;
}

export interface VerifikDriverLicenseRecord {
  documentNumber: string;
  documentType: string;
  status:
    | "ACTIVA"
    | "VENCIDA"
    | "SUSPENDIDA"
    | "CANCELADA"
    | "NO_REGISTRA"
    | "DESCONOCIDO";
  categories: VerifikDriverLicenseCategory[];
  activeCategories?: string[];
  primaryCategory?: string | null;
  licenceNumber?: string | null;
  authority?: string | null;
  restrictions?: string | null;
  hasInfractions?: boolean | null;
  expeditionDate?: string | null;
  expiryDate?: string | null;
}

export interface VerifikFullDiagnosticRecord {
  vehicle: VerifikRuntVehicleRecord;
  fines: VerifikFinesRecord;
  taxes: VerifikTaxesRecord;
  valuation: VerifikValuationRecord;
  sinister: VerifikSinisterRecord;
  picoYPlaca: VerifikPicoYPlacaRecord;
  license?: VerifikDriverLicenseRecord | null;
  syncedAt: string;
  source: "VERIFIK_OFFICIAL";
  ownershipVerified?: boolean;
  runtUnavailable?: boolean;
  runtMessage?: string;
}

export type VerifikGenericLookupResult<T> =
  { ok: true; record: T } | VerifikFailureDetails;

export type VerifikDocumentType =
  "CC" | "CE" | "PA" | "CD" | "NIT" | "TI" | "RC" | "PPT" | "PEP";

export interface VerifikRawData {
  documentType?: unknown;
  documentNumber?: unknown;
  firstName?: unknown;
  lastName?: unknown;
  fullName?: unknown;
  arrayName?: unknown;
  dateOfBirth?: unknown;
  gender?: unknown;
  isAlive?: unknown;
  expeditionDate?: unknown;
  expeditionPlace?: unknown;
  status?: unknown;
  expirationDate?: unknown;
}

export interface VerifikRawResponse {
  data?: unknown;
  value?: unknown;
  signature?: { message?: unknown; dateTime?: unknown };
  id?: unknown;
  message?: unknown;
  code?: unknown;
  error?: unknown;
  details?: unknown;
}
