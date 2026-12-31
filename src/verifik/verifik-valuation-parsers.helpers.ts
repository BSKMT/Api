export const MAX_MODEL_VALUES = 30;
export const MAX_ALTERNATIVES = 5;
export const MAX_PENALTIES = 3;

const IGNORED_SPEC_VALUES = new Set([
  "0",
  "NO APLICA",
  "NO DISPONIBLE",
  "N/A",
  "NA",
  "NINGUNO",
  "NINGUNA",
  "SIN DATO",
  "NULL",
]);

const SIBGA_PII_QUERY_KEYS = new Set([
  "nombre",
  "documento",
  "cedula",
  "documentnumber",
  "document_number",
  "email",
  "correo",
  "telefono",
  "celular",
]);

export function toBoundedStr(val: unknown, maxLen = 120): string | null {
  if (typeof val === "string") {
    const trimmed = val.trim();
    return trimmed ? trimmed.slice(0, maxLen) : null;
  }
  if (typeof val === "number" && Number.isFinite(val)) {
    return String(val);
  }
  return null;
}

export function toMeaningfulSpecStr(val: unknown, maxLen = 80): string | null {
  const str = toBoundedStr(val, maxLen);
  if (!str) return null;
  if (IGNORED_SPEC_VALUES.has(str.toUpperCase())) return null;
  return str;
}

export function parseSiNoBoolean(val: unknown): boolean | null {
  if (typeof val === "boolean") return val;
  const str = toBoundedStr(val, 24)?.toUpperCase();
  if (!str) return null;
  if (str === "SI" || str === "SÍ" || str === "YES" || str === "TRUE") {
    return true;
  }
  if (str === "NO" || str === "FALSE") {
    return false;
  }
  return null;
}

export function parsePositiveNumber(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v) && v > 0) return v;
  if (typeof v === "string") {
    const digits = v.replace(/\D/g, "");
    const parsed = digits ? Number(digits) : Number.NaN;
    return !Number.isNaN(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

export function parseRoundedPositiveNumber(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v) && v > 0) {
    return Math.round(v);
  }
  if (typeof v === "string") {
    const cleaned = v.trim().replace(",", ".");
    if (/^\d+(?:\.\d+)?$/.test(cleaned)) {
      const parsed = Math.round(Number(cleaned));
      return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
    }
  }
  return null;
}

export function parseBoundedScore(v: unknown): number | null {
  let num: number;
  if (typeof v === "number") {
    num = v;
  } else if (typeof v === "string" && v.trim()) {
    num = Number(v.trim().replace(",", "."));
  } else {
    return null;
  }
  if (!Number.isFinite(num) || num < 0 || num > 1) return null;
  return Math.round(num * 10000) / 10000;
}

export function asRecord(v: unknown): Record<string, unknown> | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) {
    return null;
  }
  return v as Record<string, unknown>;
}

export function extractNestedName(v: unknown): string | null {
  const rec = asRecord(v);
  if (rec) {
    return toBoundedStr(rec.name ?? rec.nombre);
  }
  return toBoundedStr(v);
}

export function scaleFasecoldaThousandsToCop(val: number): number {
  // Official Verifik Fasecolda docs: `valueModel[].valor` and `bcpp` are in
  // thousands of COP (e.g. `34500` => $34,500,000 COP). Values already >= 1,000,000
  // are treated as full COP.
  return val < 1_000_000 ? val * 1000 : val;
}

/**
 * Strictly validates official MinTransporte SIBGA certificate URLs
 * (NIST CSF 2.0 PR.PS-01 / PR.DS-02): HTTPS only, allowlisted host, zero PII params.
 */
export function sanitizeSibgaCertificateUrl(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  if (parsed.username || parsed.password || parsed.port) return null;
  const host = parsed.hostname.toLowerCase();
  if (
    host !== "web.mintransporte.gov.co" &&
    !host.endsWith(".mintransporte.gov.co")
  ) {
    return null;
  }
  // LOW-01: Strip PII query parameters case-insensitively before normalizing blank nombre/documento.
  for (const key of Array.from(parsed.searchParams.keys())) {
    const lower = key.toLowerCase();
    if (
      SIBGA_PII_QUERY_KEYS.has(lower) &&
      key !== "nombre" &&
      key !== "documento"
    ) {
      parsed.searchParams.delete(key);
    }
  }
  parsed.searchParams.set("nombre", "");
  parsed.searchParams.set("documento", "");
  return parsed.toString();
}
