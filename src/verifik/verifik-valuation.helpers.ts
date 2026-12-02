import type {
  VerifikValuationAlternative,
  VerifikValuationConfidence,
  VerifikValuationDetails,
  VerifikValuationFasecoldaInfo,
  VerifikValuationMatchedInfo,
  VerifikValuationModelValue,
  VerifikValuationRecord,
  VerifikValuationRuntSource,
} from "./verifik.interfaces";

const MAX_MODEL_VALUES = 30;
const MAX_ALTERNATIVES = 5;
const MAX_PENALTIES = 3;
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

function toBoundedStr(val: unknown, maxLen = 120): string | null {
  if (typeof val === "string") {
    const trimmed = val.trim();
    return trimmed ? trimmed.slice(0, maxLen) : null;
  }
  if (typeof val === "number" && Number.isFinite(val)) {
    return String(val);
  }
  return null;
}

function toMeaningfulSpecStr(val: unknown, maxLen = 80): string | null {
  const str = toBoundedStr(val, maxLen);
  if (!str) return null;
  if (IGNORED_SPEC_VALUES.has(str.toUpperCase())) return null;
  return str;
}

function parseSiNoBoolean(val: unknown): boolean | null {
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

function parsePositiveNumber(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v) && v > 0) return v;
  if (typeof v === "string") {
    const digits = v.replace(/\D/g, "");
    const parsed = digits ? Number(digits) : Number.NaN;
    return !Number.isNaN(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

function parseRoundedPositiveNumber(v: unknown): number | null {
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

function parseBoundedScore(v: unknown): number | null {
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

function asRecord(v: unknown): Record<string, unknown> | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) {
    return null;
  }
  return v as Record<string, unknown>;
}

function extractNestedName(v: unknown): string | null {
  const rec = asRecord(v);
  if (rec) {
    return toBoundedStr(rec.name ?? rec.nombre);
  }
  return toBoundedStr(v);
}

function scaleFasecoldaThousandsToCop(val: number): number {
  // Official Verifik Fasecolda docs: `valueModel[].valor` and `bcpp` are in
  // thousands of COP (e.g. `34500` => $34,500,000 COP). Values already >= 1,000,000
  // are treated as full COP.
  return val < 1_000_000 ? val * 1000 : val;
}

/**
 * Strictly validates official MinTransporte SIBGA certificate URLs
 * (NIST CSF 2.0 PR.PS-01 / PR.DS-02): HTTPS only, allowlisted host, zero PII params.
 */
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

function parseSibgaValuesByModel(raw: unknown): VerifikValuationModelValue[] {
  if (!Array.isArray(raw)) return [];
  const items: VerifikValuationModelValue[] = [];
  for (const entry of raw) {
    const rec = asRecord(entry);
    if (!rec) continue;
    const model = parsePositiveNumber(rec.model ?? rec.modelo);
    const commercialValue = parsePositiveNumber(
      rec.commercialValue ?? rec.valor,
    );
    if (model !== null && commercialValue !== null) {
      items.push({ model, commercialValue });
    }
  }
  items.sort((a, b) => b.model - a.model);
  return items.slice(0, MAX_MODEL_VALUES);
}

function parseFasecoldaValuesByModel(
  raw: unknown,
): VerifikValuationModelValue[] {
  if (!Array.isArray(raw)) return [];
  const byModel = new Map<number, VerifikValuationModelValue>();
  for (const entry of raw) {
    const rec = asRecord(entry);
    if (!rec) continue;
    const model = parsePositiveNumber(rec.modelo ?? rec.model);
    const rawVal = parsePositiveNumber(rec.valor ?? rec.value);
    if (model !== null && rawVal !== null) {
      const condition = toMeaningfulSpecStr(rec.estado, 20);
      const item: VerifikValuationModelValue = {
        model,
        commercialValue: scaleFasecoldaThousandsToCop(rawVal),
        ...(condition ? { condition } : {}),
      };
      const existing = byModel.get(model);
      // Prefer "USADO" entry if both USADO and NUEVO appear for the same year
      if (!existing || condition?.toUpperCase() === "USADO") {
        byModel.set(model, item);
      }
    }
  }
  const items = Array.from(byModel.values());
  items.sort((a, b) => b.model - a.model);
  return items.slice(0, MAX_MODEL_VALUES);
}

function parseFasecoldaPenalties(rawDetails: unknown): string[] {
  const rec = asRecord(rawDetails);
  if (!rec || !Array.isArray(rec.penalties)) return [];
  const out: string[] = [];
  for (const entry of rec.penalties) {
    if (out.length >= MAX_PENALTIES) break;
    const str = toBoundedStr(entry, 240);
    if (str) out.push(str);
  }
  return out;
}

function parseFasecoldaInfo(
  fasecoldaObj: Record<string, unknown>,
): VerifikValuationFasecoldaInfo | null {
  if (Object.keys(fasecoldaObj).length === 0) return null;

  const lineParts = [
    toMeaningfulSpecStr(fasecoldaObj.line1, 50),
    toMeaningfulSpecStr(fasecoldaObj.line2, 50),
    toMeaningfulSpecStr(fasecoldaObj.line3, 50),
  ].filter((part): part is string => Boolean(part));
  const referenceName = lineParts.length > 0 ? lineParts.join(" ") : null;

  const rawBcpp = parsePositiveNumber(fasecoldaObj.bcpp);
  const bcppValue =
    rawBcpp !== null ? scaleFasecoldaThousandsToCop(rawBcpp) : null;
  const penalties = parseFasecoldaPenalties(fasecoldaObj.matchDetails);

  // Strictly motorcycle-relevant catalog attributes (excludes car-only catalog noise
  // such as `airbags`, `doors`, `sunroofShow`, `electricGlasses`, `reverseCameraShow`).
  const info: VerifikValuationFasecoldaInfo = {
    code: toMeaningfulSpecStr(
      fasecoldaObj.code ?? fasecoldaObj.codigoFasecolda,
      30,
    ),
    homoloCode: toMeaningfulSpecStr(fasecoldaObj.homoloCode, 30),
    referenceName,
    brand: toMeaningfulSpecStr(
      fasecoldaObj.marke ?? fasecoldaObj.brand ?? fasecoldaObj.marca,
      60,
    ),
    typology: toMeaningfulSpecStr(fasecoldaObj.typology, 80),
    category: toMeaningfulSpecStr(fasecoldaObj.category, 40),
    vehicleClass: toMeaningfulSpecStr(
      fasecoldaObj.class ?? fasecoldaObj.vehicleClass,
      50,
    ),
    bcppValue,
    matchConfidence: parseBoundedScore(fasecoldaObj.matchConfidence),
    matchSource: toMeaningfulSpecStr(fasecoldaObj.matchSource, 40),
    country: toMeaningfulSpecStr(fasecoldaObj.country, 40),
    imported: parseSiNoBoolean(fasecoldaObj.importedShow),
    service: toMeaningfulSpecStr(fasecoldaObj.service, 40),
    cylinderCapacity: toMeaningfulSpecStr(fasecoldaObj.cylinderCapacity, 20),
    powerHp: parseRoundedPositiveNumber(fasecoldaObj.power),
    weightKg: parseRoundedPositiveNumber(fasecoldaObj.weight),
    brakes: toMeaningfulSpecStr(fasecoldaObj.brakes, 50),
    hasAbs: parseSiNoBoolean(fasecoldaObj.absShow),
    fuel: toMeaningfulSpecStr(fasecoldaObj.fuel, 40),
    fuelSystem: toMeaningfulSpecStr(
      fasecoldaObj.foodSystem ?? fasecoldaObj.fuelSystem,
      50,
    ),
    gearboxType: toMeaningfulSpecStr(fasecoldaObj.typeBox, 40),
    transmission: toMeaningfulSpecStr(fasecoldaObj.transmission, 40),
    traction: toMeaningfulSpecStr(fasecoldaObj.traction, 40),
    rearSuspension: toMeaningfulSpecStr(fasecoldaObj.rearSuspension, 50),
    headlightsType: toMeaningfulSpecStr(fasecoldaObj.typeHeadlights, 40),
    tachometer: toMeaningfulSpecStr(fasecoldaObj.tachometer, 40),
    passengers: toMeaningfulSpecStr(fasecoldaObj.capacityPassengers, 10),
    ...(penalties.length > 0 ? { penalties } : {}),
  };

  const hasContent = Object.values(info).some((v) =>
    Array.isArray(v) ? v.length > 0 : v !== null && v !== undefined,
  );
  return hasContent ? info : null;
}

function parseMatchedInfo(raw: unknown): {
  avalId: string | null;
  matched: VerifikValuationMatchedInfo | null;
} {
  const rec = asRecord(raw);
  if (!rec) return { avalId: null, matched: null };

  const avalId = toBoundedStr(rec.avalId, 40);
  const matched: VerifikValuationMatchedInfo = {
    vehicleType: extractNestedName(rec.vehicleType),
    vehicleClass: extractNestedName(rec.vehicleClass),
    brand: extractNestedName(rec.brand),
    line: extractNestedName(rec.line),
    cylinderCapacity: toBoundedStr(rec.cylinderCapacity, 20),
    score: parseBoundedScore(rec.score),
  };

  const hasContent = Object.values(matched).some((v) => v !== null);
  return { avalId, matched: hasContent ? matched : null };
}

function parseConfidenceInfo(raw: unknown): VerifikValuationConfidence | null {
  const rec = asRecord(raw);
  if (!rec) return null;

  const brandRec = asRecord(rec.brand);
  const lineRec = asRecord(rec.line);
  const classRec = asRecord(rec.vehicleClass);

  const confidence: VerifikValuationConfidence = {
    overall: toBoundedStr(rec.overall, 40),
    brandScore: parseBoundedScore(brandRec?.score),
    lineScore: parseBoundedScore(lineRec?.score),
    vehicleClassScore: parseBoundedScore(classRec?.score),
  };

  const hasContent = Object.values(confidence).some((v) => v !== null);
  return hasContent ? confidence : null;
}

function parseAlternatives(raw: unknown): VerifikValuationAlternative[] {
  if (!Array.isArray(raw)) return [];
  const list: VerifikValuationAlternative[] = [];
  for (const entry of raw) {
    if (list.length >= MAX_ALTERNATIVES) break;
    const rec = asRecord(entry);
    if (!rec) continue;
    const brand = extractNestedName(rec.brand);
    const line = extractNestedName(rec.line);
    const score = parseBoundedScore(rec.score);
    if (brand && line && score !== null) {
      list.push({
        brand,
        line,
        vehicleClass: extractNestedName(rec.vehicleClass),
        score,
      });
    }
  }
  return list;
}

function parseRuntSource(raw: unknown): VerifikValuationRuntSource | null {
  const rec = asRecord(raw);
  if (!rec) return null;

  const source: VerifikValuationRuntSource = {
    brand: toBoundedStr(rec.marca ?? rec.brand, 80),
    line: toBoundedStr(rec.linea ?? rec.line, 100),
    model: toBoundedStr(rec.modelo ?? rec.model, 10),
    displacementCc: toBoundedStr(rec.cilindraje ?? rec.displacementCc, 20),
    vehicleClass: toBoundedStr(rec.claseVehiculo ?? rec.vehicleClass, 60),
    bodyType: toBoundedStr(rec.tipoCarroceria ?? rec.bodyType, 60),
    fuelType: toBoundedStr(rec.tipoCombustible ?? rec.fuelType, 40),
    serviceType: toBoundedStr(rec.tipoServicio ?? rec.serviceType, 40),
    seatedPassengers: toBoundedStr(rec.pasajerosSentados, 10),
    loadCapacity: toBoundedStr(rec.capacidadCarga, 30),
  };

  const hasContent = Object.values(source).some((v) => v !== null);
  return hasContent ? source : null;
}

function extractFasecoldaValue(
  fasecoldaObj: Record<string, unknown>,
  vehicleYear?: number | null,
): number | null {
  const valueModels = Array.isArray(fasecoldaObj.valueModel)
    ? (fasecoldaObj.valueModel as unknown[])
    : null;
  if (valueModels && valueModels.length > 0) {
    const targetYear =
      vehicleYear ?? parsePositiveNumber(fasecoldaObj.year) ?? null;
    const matched = targetYear
      ? valueModels.find((entry) => {
          const rec = asRecord(entry);
          return rec ? parsePositiveNumber(rec.modelo) === targetYear : false;
        })
      : null;
    const chosen = asRecord(matched ?? valueModels[0]);
    const modelVal = parsePositiveNumber(chosen?.valor);
    if (modelVal !== null) {
      return scaleFasecoldaThousandsToCop(modelVal);
    }
  }

  const bcppVal = parsePositiveNumber(fasecoldaObj.bcpp);
  if (bcppVal !== null) {
    return scaleFasecoldaThousandsToCop(bcppVal);
  }

  return (
    parsePositiveNumber(fasecoldaObj.valor) ??
    parsePositiveNumber(fasecoldaObj.valorComercial) ??
    parsePositiveNumber(fasecoldaObj.value) ??
    parsePositiveNumber(fasecoldaObj.precio)
  );
}

function extractSibgaValue(sibgaObj: Record<string, unknown>): number | null {
  const valBlock = asRecord(sibgaObj.valuation);
  if (valBlock) {
    const commercial = parsePositiveNumber(valBlock.commercialValue);
    if (commercial !== null) return commercial;
  }
  return (
    parsePositiveNumber(sibgaObj.avaluo) ??
    parsePositiveNumber(sibgaObj.valorAvaluo) ??
    parsePositiveNumber(sibgaObj.valuation) ??
    parsePositiveNumber(sibgaObj.baseGravable)
  );
}

function buildValuationDetails(
  fasecoldaObj: Record<string, unknown>,
  sibgaObj: Record<string, unknown>,
  marketMin: number | null,
  marketMax: number | null,
  fValue: number | null,
  sValue: number | null,
  vehicleYear?: number | null,
): VerifikValuationDetails | null {
  const valBlock = asRecord(sibgaObj.valuation);
  const period =
    parsePositiveNumber(sibgaObj.period ?? valBlock?.period) ?? null;
  const modelYear =
    parsePositiveNumber(sibgaObj.model ?? valBlock?.model) ??
    parsePositiveNumber(fasecoldaObj.year) ??
    vehicleYear ??
    null;
  const { avalId, matched } = parseMatchedInfo(sibgaObj.matched);
  const confidence = parseConfidenceInfo(sibgaObj.confidence);
  const valuesByModel = parseSibgaValuesByModel(sibgaObj.valuesByModel);
  const fasecoldaValuesByModel = parseFasecoldaValuesByModel(
    fasecoldaObj.valueModel,
  );
  const alternatives = parseAlternatives(sibgaObj.alternatives);
  const certificateUrl = sanitizeSibgaCertificateUrl(sibgaObj.certificateUrl);
  const runtSource = parseRuntSource(sibgaObj.runtSource);
  const fasecolda = parseFasecoldaInfo(fasecoldaObj);
  const needsReview = sibgaObj.needsReview === true;
  const reviewReason = toBoundedStr(sibgaObj.reviewReason, 200);

  let source: string | null = toBoundedStr(sibgaObj.source, 40);
  if (!source) {
    if (fValue !== null && sValue !== null) {
      source = "FASECOLDA_SIBGA";
    } else if (sValue !== null) {
      source = "SIBGA";
    } else if (fValue !== null) {
      source = "FASECOLDA";
    }
  }

  const hasAnyDetail = Boolean(
    source ||
    period ||
    avalId ||
    matched ||
    confidence ||
    certificateUrl ||
    runtSource ||
    fasecolda ||
    valuesByModel.length > 0 ||
    fasecoldaValuesByModel.length > 0 ||
    alternatives.length > 0,
  );
  if (!hasAnyDetail) return null;

  return {
    source,
    period,
    modelYear,
    avalId,
    marketMin,
    marketMax,
    matched,
    confidence,
    needsReview,
    reviewReason,
    valuesByModel,
    fasecoldaValuesByModel,
    alternatives,
    certificateUrl,
    runtSource,
    fasecolda,
  };
}

export function normalizeValuation(
  rawFasecolda: unknown,
  rawSibga: unknown,
  plate: string,
  vehicleYear?: number | null,
): VerifikValuationRecord {
  const fasecoldaObj = asRecord(rawFasecolda) ?? {};
  const sibgaObj = asRecord(rawSibga) ?? {};

  const fValue = extractFasecoldaValue(fasecoldaObj, vehicleYear);
  const sValue = extractSibgaValue(sibgaObj);

  const bestVal = fValue ?? sValue ?? 0;
  const marketMin = bestVal > 0 ? Math.round(bestVal * 0.93) : null;
  const marketMax = bestVal > 0 ? Math.round(bestVal * 1.07) : null;

  const codeCandidate =
    fasecoldaObj.code ??
    fasecoldaObj.homoloCode ??
    fasecoldaObj.codigoFasecolda;
  const fasecoldaCode =
    typeof codeCandidate === "string" && codeCandidate.trim()
      ? codeCandidate.trim()
      : null;

  let status: VerifikValuationRecord["status"] = "DESCONOCIDO";
  if (fValue !== null && sValue !== null) {
    status = "VERIFICADO";
  } else if (fValue !== null || sValue !== null || fasecoldaCode !== null) {
    status = "PARCIAL";
  }

  const details = buildValuationDetails(
    fasecoldaObj,
    sibgaObj,
    marketMin,
    marketMax,
    fValue,
    sValue,
    vehicleYear,
  );

  return {
    plate,
    fasecoldaCode,
    fasecoldaValue: fValue,
    sibgaValuation: sValue,
    marketMin,
    marketMax,
    currency: "COP",
    lastUpdatedYear:
      parsePositiveNumber(sibgaObj.period) ?? new Date().getFullYear(),
    status,
    details,
  };
}
