/** Official allowed documentType sets documented in https://docs.verifik.co/ */
export const RUNT_VEHICLE_ALLOWED_DOC_TYPES = new Set([
  "CC",
  "CE",
  "PA",
  "NIT",
]);

export const RUNT_DRIVER_ALLOWED_DOC_TYPES = new Set(["CC", "CE", "PA", "PPT"]);

export const BOGOTA_TAX_ALLOWED_DOC_TYPES = new Set(["CC", "NIT"]);

export const SIMIT_ALLOWED_DOC_TYPES = new Set(["CC", "PA", "CE", "TI", "RC"]);

export function strOrNull(v: unknown): string | null {
  return typeof v === "string" && v.trim() ? v.trim() : null;
}

export function numOrNull(v: unknown): number | null {
  if (typeof v === "number" && !Number.isNaN(v) && v > 0) return v;
  if (typeof v === "string") {
    const parsed = Number(v.replace(/\D/g, ""));
    return !Number.isNaN(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

export function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
}

export function normalizeRuntDate(val: unknown): string | null {
  if (typeof val !== "string" || !val.trim()) {
    return null;
  }
  const s = val.trim();
  const ddmmyyyyMatch = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s);
  if (ddmmyyyyMatch) {
    const [, d, m, y] = ddmmyyyyMatch;
    return `${y}-${m.padStart(2, "0")}-${d.padStart(2, "0")}`;
  }
  const isoMatch = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (isoMatch) {
    return `${isoMatch[1]}-${isoMatch[2]}-${isoMatch[3]}`;
  }
  return s;
}

export function extractFirstObject(
  raw: unknown,
): Record<string, unknown> | null {
  if (!raw) return null;
  if (Array.isArray(raw)) {
    const first: unknown = (raw as unknown[])[0];
    return typeof first === "object" && first !== null
      ? (first as Record<string, unknown>)
      : null;
  }
  return typeof raw === "object" ? (raw as Record<string, unknown>) : null;
}

/**
 * Normalizes document type to the exact codes accepted by Verifik and Colombian RUNT:
 * - CC: Cédula de Ciudadanía
 * - CE: Cédula de Extranjería
 * - PA: Pasaporte (Verifik requires "PA" instead of "P" or "PASAPORTE")
 * - CD: Carné Diplomático
 * - NIT: Número de Identificación Tributaria
 * - TI: Tarjeta de Identidad
 * - RC: Registro Civil
 * - PPT: Permiso por Protección Temporal
 * - PEP: Permiso Especial de Permanencia
 */
export function normalizeRuntDocumentType(rawType?: string | null): string {
  if (!rawType) return "CC";
  const clean = rawType
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim()
    .toUpperCase();

  if (
    clean === "CC" ||
    clean.includes("CIUDADAN") ||
    clean.includes("CEDULA DE CIUDADAN")
  ) {
    return "CC";
  }
  if (clean === "CE" || clean.includes("EXTRANJER")) {
    return "CE";
  }
  if (clean === "PA" || clean === "P" || clean.includes("PASAPORTE")) {
    return "PA";
  }
  if (
    clean === "CD" ||
    clean === "D" ||
    clean.includes("DIPLOMAT") ||
    clean.includes("CARNE") ||
    clean.includes("CARNET")
  ) {
    return "CD";
  }
  if (clean === "NIT" || clean.includes("TRIBUTARI")) {
    return "NIT";
  }
  if (
    clean === "TI" ||
    clean.includes("TARJETA DE IDENTIDAD") ||
    clean === "TARJETA IDENTIDAD"
  ) {
    return "TI";
  }
  if (clean === "RC" || clean.includes("REGISTRO CIVIL")) {
    return "RC";
  }
  if (clean === "PPT" || clean.includes("PROTECCION TEMPORAL")) {
    return "PPT";
  }
  if (clean === "PEP" || clean.includes("ESPECIAL DE PERMANENCIA")) {
    return "PEP";
  }

  return clean;
}

/**
 * Normalizes document numbers according to document type.
 * - CC, CE, PPT, PEP, TI, RC, NIT: strictly numeric per Verifik Colombia guide.
 * - PA (Pasaporte), CD (Carné Diplomático): preserves alphanumeric characters.
 */
export function normalizeRuntDocumentNumber(
  docType?: string | null,
  rawNumber?: string | null,
): string {
  if (!rawNumber) return "";
  const trimmed = rawNumber.trim().toUpperCase();
  const normalizedType = normalizeRuntDocumentType(docType);

  if (
    normalizedType === "CC" ||
    normalizedType === "CE" ||
    normalizedType === "PPT" ||
    normalizedType === "PEP" ||
    normalizedType === "TI" ||
    normalizedType === "RC" ||
    normalizedType === "NIT"
  ) {
    return trimmed.replace(/\D/g, "");
  }

  // Alphanumeric documents (Passports, Carné Diplomático)
  return trimmed.replace(/[^A-Z0-9]/g, "");
}
