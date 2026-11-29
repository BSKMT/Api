import type {
  VerifikValuationAlternative,
  VerifikValuationConfidence,
  VerifikValuationDetails,
  VerifikValuationMatchedInfo,
  VerifikValuationModelValue,
  VerifikValuationRecord,
  VerifikValuationRuntSource,
} from "./verifik.interfaces";

const MAX_MODEL_VALUES = 30;
const MAX_ALTERNATIVES = 5;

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

function parsePositiveNumber(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v) && v > 0) return v;
  if (typeof v === "string") {
    const digits = v.replace(/\D/g, "");
    const parsed = digits ? Number(digits) : Number.NaN;
    return !Number.isNaN(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

function parseBoundedScore(v: unknown): number | null {
  if (typeof v !== "number" || !Number.isFinite(v)) return null;
  if (v < 0 || v > 1) return null;
  return Math.round(v * 10000) / 10000;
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
export function sanitizeSibgaCertificateUrl(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  const host = parsed.hostname.toLowerCase();
  if (
    host !== "web.mintransporte.gov.co" &&
    !host.endsWith(".mintransporte.gov.co")
  ) {
    return null;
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
  const items: VerifikValuationModelValue[] = [];
  for (const entry of raw) {
    const rec = asRecord(entry);
    if (!rec) continue;
    const model = parsePositiveNumber(rec.modelo ?? rec.model);
    const rawVal = parsePositiveNumber(rec.valor ?? rec.value);
    if (model !== null && rawVal !== null) {
      items.push({
        model,
        commercialValue: scaleFasecoldaThousandsToCop(rawVal),
      });
    }
  }
  items.sort((a, b) => b.model - a.model);
  return items.slice(0, MAX_MODEL_VALUES);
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
