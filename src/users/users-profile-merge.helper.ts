import { LEGAL_API_LOCKED_FIELDS } from "./users-official-number.helper";

const MOTO_RUNT_META_FIELDS = [
  "verificadaRunt",
  "verificadaAt",
  "estadoRunt",
] as const;

const MOTO_RUNT_AUTHORITATIVE_FIELDS = [
  "soatVigencia",
  "tecnomecanicaVigencia",
  "marcaMoto",
  "lineaMoto",
  "anioMoto",
  "cilindraje",
  "colorMoto",
  "documentoPropietario",
  "tipoDocumentoPropietario",
] as const;

const KYC_LOCKED_PERSONAL_FIELDS = [
  "tipoDocumento",
  "numeroDocumento",
  "primerNombre",
  "segundoNombre",
  "primerApellido",
  "segundoApellido",
  "nacionalidad",
] as const;

const KYC_LOCKED_IF_POPULATED_FIELDS = ["fechaNacimiento", "genero"] as const;

export interface CertifiedIdentitySnapshot {
  dateOfBirth?: string | null;
  gender?: string | null;
}

function hasNonEmptyString(val: unknown): boolean {
  return typeof val === "string" && val.trim().length > 0;
}

/**
 * Returns optional `datos-personales` fields that were actually returned and
 * certified by the official identity provider (Verifik). Fields not returned
 * by the provider (e.g. standard `/v2/co/cedula` which omits DOB and gender)
 * remain user-editable so members can complete and correct them.
 */
export function getCertifiedOptionalPersonalFields(
  identityVerification?: CertifiedIdentitySnapshot | null,
  personalSection?: Record<string, unknown> | null,
): string[] {
  if (!identityVerification) return [];
  const certified: string[] = [];
  const hasDob = hasNonEmptyString(identityVerification.dateOfBirth);
  const hasGender = hasNonEmptyString(identityVerification.gender);
  if (
    hasDob &&
    (!personalSection || hasNonEmptyString(personalSection.fechaNacimiento))
  ) {
    certified.push("fechaNacimiento");
  }
  if (
    hasGender &&
    (!personalSection || hasNonEmptyString(personalSection.genero))
  ) {
    certified.push("genero");
  }
  return certified;
}

function normalizePlateValue(val: unknown): string {
  if (typeof val !== "string") return "";
  return val
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "");
}

function normalizeComparableString(val: unknown): string {
  if (typeof val === "string")
    return val.trim().replace(/\s+/g, " ").toLowerCase();
  if (typeof val === "number") return String(val);
  return "";
}

export function hasOfficialLicenseConsultation(
  section?: Record<string, unknown> | null,
): boolean {
  if (!section) return false;
  return (
    section.licenciaVerificadaRunt === "true" ||
    section.licenciaVerificadaRunt === true ||
    section.licenciaEstadoRunt === "NO_REGISTRA"
  );
}

export function mergePreservedFields(
  existing: Record<string, unknown>,
  sanitizedData: Record<string, unknown>,
  fields: readonly string[],
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...sanitizedData };
  for (const field of fields) {
    if (existing[field] !== undefined) {
      merged[field] = existing[field];
    }
  }
  return merged;
}

function mergeVerifiedPersonalSection(
  existing: Record<string, unknown>,
  sanitizedData: Record<string, unknown>,
  certifiedOptionalFields: readonly string[],
): Record<string, unknown> {
  const merged = mergePreservedFields(
    existing,
    sanitizedData,
    KYC_LOCKED_PERSONAL_FIELDS,
  );
  for (const field of KYC_LOCKED_IF_POPULATED_FIELDS) {
    if (!certifiedOptionalFields.includes(field)) continue;
    const prevVal = existing[field];
    if (hasNonEmptyString(prevVal)) {
      merged[field] = prevVal;
    }
  }
  return merged;
}

function mergeMotorcycleSection(
  existing: Record<string, unknown>,
  sanitizedData: Record<string, unknown>,
): Record<string, unknown> {
  // ID.RA-01: Preserve server-owned RUNT verification metadata ONLY when plate AND
  // all RUNT-authoritative fields remain unmodified; editing any RUNT field revokes verification.
  const prevPlate = normalizePlateValue(existing.placaMoto);
  const nextPlate = normalizePlateValue(sanitizedData.placaMoto);
  if (!prevPlate || prevPlate !== nextPlate) {
    return sanitizedData;
  }
  const runtFieldModified = MOTO_RUNT_AUTHORITATIVE_FIELDS.some((field) => {
    const prevVal = normalizeComparableString(existing[field]);
    if (!prevVal) return false;
    const nextVal = normalizeComparableString(sanitizedData[field]);
    return nextVal !== prevVal;
  });
  if (runtFieldModified) {
    return sanitizedData;
  }
  return mergePreservedFields(existing, sanitizedData, MOTO_RUNT_META_FIELDS);
}

export function applySectionToProfile(
  profile: Record<string, unknown>,
  sectionId: string,
  sanitizedData: Record<string, unknown>,
  isIdentityVerified = false,
  certifiedOptionalFields: readonly string[] = [],
): void {
  const existing =
    (profile[sectionId] as Record<string, unknown> | undefined) ?? {};
  switch (sectionId) {
    case "membresia-ecosistema":
      profile[sectionId] = { ...existing, ...sanitizedData };
      break;
    case "datos-personales":
      profile[sectionId] = isIdentityVerified
        ? mergeVerifiedPersonalSection(
            existing,
            sanitizedData,
            certifiedOptionalFields,
          )
        : sanitizedData;
      break;
    case "contacto":
      profile[sectionId] = mergePreservedFields(existing, sanitizedData, [
        "correoInstitucional",
      ]);
      break;
    case "motocicleta":
      profile[sectionId] = mergeMotorcycleSection(existing, sanitizedData);
      break;
    case "documentacion-legal":
      // PR.DS-05 / PR.DS-06: All 9 RUNT license fields are strictly server-owned
      // (stripped from client payloads in UpdateProfileSectionDto). Preserve the
      // existing RUNT-sourced values while letting non-API fields (e.g. poseeSeguroMoto)
      // be updated by the member.
      profile[sectionId] = mergePreservedFields(
        existing,
        sanitizedData,
        LEGAL_API_LOCKED_FIELDS,
      );
      break;
    default:
      profile[sectionId] = sanitizedData;
      break;
  }
}

export const SECTION_REQUIRED_FIELDS: Record<string, string[]> = {
  "datos-personales": [
    "primerNombre",
    "primerApellido",
    "tipoDocumento",
    "numeroDocumento",
    "fechaNacimiento",
    "nacionalidad",
  ],
  contacto: [
    "celular",
    "direccionResidencia",
    "barrio",
    "ciudad",
    "departamento",
    "contactoEmergenciaNombre",
    "contactoEmergenciaParentesco",
    "contactoEmergenciaTelefono",
  ],
  motocicleta: [
    "marcaMoto",
    "lineaMoto",
    "anioMoto",
    "cilindraje",
    "placaMoto",
    "tipoMoto",
  ],
  "salud-seguridad": ["grupoSanguineo", "eps"],
  "documentacion-legal": [
    "licenciaConduccionCategoria",
    "licenciaConduccionNumero",
    "poseeSeguroMoto",
  ],
  "experiencia-motera": ["anosExperiencia"],
};

export function isSectionValid(
  sectionId: string,
  data: Record<string, unknown>,
  isIdentityVerified = false,
): boolean {
  if (sectionId === "datos-personales" && !isIdentityVerified) {
    return false;
  }
  const reqFields = SECTION_REQUIRED_FIELDS[sectionId];
  if (!reqFields) return true;
  return reqFields.every((f) => {
    const val = data[f];
    if (typeof val === "string") {
      return val.trim().length > 0;
    }
    if (typeof val === "number") {
      return !Number.isNaN(val);
    }
    if (typeof val === "boolean") {
      return true;
    }
    return false;
  });
}
