import type { VerifikDocumentType } from "../verifik/verifik.service";

export const DOCUMENT_TYPE_MAP: Array<{
  label: RegExp;
  verifik: VerifikDocumentType;
}> = [
  { label: /^CEDULA DE CIUDADANIA$/, verifik: "CC" },
  { label: /^CC$/, verifik: "CC" },
  { label: /^CEDULA DE EXTRANJERIA$/, verifik: "CE" },
  { label: /^CE$/, verifik: "CE" },
  { label: /^PPT$/, verifik: "PPT" },
  { label: /PROTECCION TEMPORAL/, verifik: "PPT" },
  { label: /^PEP$/, verifik: "PEP" },
  { label: /PERMANENCIA/, verifik: "PEP" },
  { label: /^PASAPORTE$/, verifik: "PA" },
  { label: /^PA$/, verifik: "PA" },
  { label: /^CARNE DIPLOMATICO$/, verifik: "CD" },
  { label: /^CD$/, verifik: "CD" },
  { label: /^NIT$/, verifik: "NIT" },
  { label: /^TARJETA DE IDENTIDAD$/, verifik: "TI" },
  { label: /^TI$/, verifik: "TI" },
  { label: /^REGISTRO CIVIL$/, verifik: "RC" },
  { label: /^RC$/, verifik: "RC" },
];

export const DOCUMENT_NUMBER_PATTERN: Record<VerifikDocumentType, RegExp> = {
  CC: /^\d{5,10}$/,
  CE: /^\d{4,12}$/,
  PPT: /^\d{3,15}$/,
  PEP: /^\d{15}$/,
  PA: /^[A-Z0-9]{5,20}$/i,
  CD: /^[A-Z0-9]{3,20}$/i,
  NIT: /^\d{8,11}$/,
  TI: /^\d{10,11}$/,
  RC: /^\d{10,11}$/,
};

export const REQUIRES_EXPEDITION_DATE: Record<VerifikDocumentType, boolean> = {
  CC: false,
  CE: true,
  PPT: true,
  PEP: true,
  PA: false,
  CD: false,
  NIT: false,
  TI: false,
  RC: false,
};

export const NAME_SIMILARITY_THRESHOLD = 0.75;
const MAX_DECLARED_NAME_LENGTH = 100;
const MAX_DECLARED_NAME_TOKENS = 6;
const MIN_TOKEN_DICE_SIMILARITY = 0.6;
const SPANISH_NAME_PARTICLES = new Set([
  "DE",
  "DEL",
  "LA",
  "LAS",
  "LOS",
  "Y",
  "E",
]);

export function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export function mapDocumentType(raw: string): VerifikDocumentType | null {
  if (!raw) return null;
  const normalized = raw
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toUpperCase()
    .trim();
  for (const entry of DOCUMENT_TYPE_MAP) {
    if (entry.label.test(normalized)) return entry.verifik;
  }
  return null;
}

export function normalizeName(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toUpperCase()
    .replace(/[^A-Z\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function mapOfficialGender(gender: string): string | null {
  const normalized = normalizeName(gender);
  if (normalized === "HOMBRE" || normalized === "M") return "MASCULINO";
  if (normalized === "MUJER" || normalized === "F") return "FEMENINO";
  return null;
}

export function mapOfficialGenderToLabel(gender: string): string | null {
  const mapped = mapOfficialGender(gender);
  if (mapped === "MASCULINO") return "Masculino";
  if (mapped === "FEMENINO") return "Femenino";
  return null;
}

export function diceCoefficient(a: string, b: string): number {
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return 0;

  const bigrams = new Map<string, number>();
  for (let i = 0; i < b.length - 1; i++) {
    const gram = b.slice(i, i + 2);
    bigrams.set(gram, (bigrams.get(gram) ?? 0) + 1);
  }

  let intersections = 0;
  for (let i = 0; i < a.length - 1; i++) {
    const gram = a.slice(i, i + 2);
    const count = bigrams.get(gram) ?? 0;
    if (count > 0) {
      bigrams.set(gram, count - 1);
      intersections++;
    }
  }

  return (2 * intersections) / (a.length - 1 + b.length - 1);
}

function extractMeaningfulTokens(tokens: string[]): string[] {
  return tokens.filter((t) => t.length >= 2 && !SPANISH_NAME_PARTICLES.has(t));
}

function subsetCoversCoreName(tokensA: string[], tokensB: string[]): boolean {
  const setB = new Set(tokensB);
  if (!tokensA.every((t) => setB.has(t))) {
    return false;
  }

  const meaningfulA = extractMeaningfulTokens(tokensA);
  if (new Set(meaningfulA).size < 2) {
    return false;
  }

  if (tokensB.length >= 4) {
    const splitIdx = Math.floor(tokensB.length / 2);
    const firstHalf = new Set(tokensB.slice(0, splitIdx));
    const secondHalf = new Set(tokensB.slice(splitIdx));
    const coversFirst = meaningfulA.some((t) => firstHalf.has(t));
    const coversSecond = meaningfulA.some((t) => secondHalf.has(t));
    return coversFirst && coversSecond;
  }

  return true;
}

function allMeaningfulTokensFuzzyMatch(
  tokensA: string[],
  tokensB: string[],
): boolean {
  const meaningfulA = extractMeaningfulTokens(tokensA);
  const meaningfulB = extractMeaningfulTokens(tokensB);
  if (new Set(meaningfulA).size < 2 || meaningfulB.length === 0) {
    return false;
  }
  return meaningfulA.every((tokenA) =>
    meaningfulB.some(
      (tokenB) =>
        tokenA === tokenB ||
        diceCoefficient(tokenA, tokenB) >= MIN_TOKEN_DICE_SIMILARITY,
    ),
  );
}

export function namesMatch(declared: string, official: string): boolean {
  if (!declared || !official) return false;
  if (declared.trim().length > MAX_DECLARED_NAME_LENGTH) return false;

  const a = normalizeName(declared);
  const b = normalizeName(official);
  if (!a || !b) return false;

  const tokensA = a.split(" ");
  if (tokensA.length > MAX_DECLARED_NAME_TOKENS) return false;
  if (a === b) return true;

  const tokensB = b.split(" ");
  if (subsetCoversCoreName(tokensA, tokensB)) {
    return true;
  }

  return (
    diceCoefficient(a, b) >= NAME_SIMILARITY_THRESHOLD &&
    allMeaningfulTokensFuzzyMatch(tokensA, tokensB)
  );
}

export function parseOfficialNames(record: {
  firstName?: string | null;
  lastName?: string | null;
  fullName?: string | null;
  arrayName?: string[];
}): {
  primerNombre: string;
  segundoNombre: string;
  primerApellido: string;
  segundoApellido: string;
} {
  const firstParts = (record.firstName ?? "")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  const lastParts = (record.lastName ?? "").trim().split(/\s+/).filter(Boolean);

  // Prefer structured firstName/lastName returned by Verifik over arrayName heuristics:
  // prevents compound given names (e.g. firstName="JUAN CARLOS", lastName="PEREZ") from
  // misassigning "CARLOS" as primerApellido and breaking /v3/co/runt/conductor lookups.
  if (firstParts.length > 0 && lastParts.length > 0) {
    return {
      primerNombre: firstParts[0],
      segundoNombre: firstParts.slice(1).join(" "),
      primerApellido: lastParts[0],
      segundoApellido: lastParts.slice(1).join(" "),
    };
  }

  const cleanTokens = (record.arrayName ?? []).filter(
    (token): token is string =>
      typeof token === "string" && token.trim().length > 0,
  );

  if (cleanTokens.length >= 4) {
    return {
      primerNombre: cleanTokens[0],
      segundoNombre: cleanTokens[1],
      primerApellido: cleanTokens[2],
      segundoApellido: cleanTokens.slice(3).join(" "),
    };
  }

  if (cleanTokens.length === 3) {
    return {
      primerNombre: cleanTokens[0],
      segundoNombre: "",
      primerApellido: cleanTokens[1],
      segundoApellido: cleanTokens[2],
    };
  }

  if (cleanTokens.length === 2) {
    return {
      primerNombre: cleanTokens[0],
      segundoNombre: "",
      primerApellido: cleanTokens[1],
      segundoApellido: "",
    };
  }

  return {
    primerNombre: firstParts[0] || (cleanTokens[0] ?? ""),
    segundoNombre: firstParts.slice(1).join(" ") || "",
    primerApellido: lastParts[0] || (cleanTokens[1] ?? ""),
    segundoApellido: lastParts.slice(1).join(" ") || (cleanTokens[2] ?? ""),
  };
}

export function mapVerifikTypeToLabel(type: VerifikDocumentType): string {
  switch (type) {
    case "CC":
      return "Cédula de Ciudadanía";
    case "CE":
      return "Cédula de Extranjería";
    case "PPT":
      return "Permiso de Protección Temporal";
    case "PEP":
      return "Permiso Especial de Permanencia";
    case "PA":
      return "Pasaporte";
    case "CD":
      return "Carné Diplomático";
    case "NIT":
      return "NIT";
    case "TI":
      return "Tarjeta de Identidad";
    case "RC":
      return "Registro Civil";
    default:
      return type;
  }
}
