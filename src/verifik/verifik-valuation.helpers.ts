import type {
  VerifikValuationAlternative,
  VerifikValuationConfidence,
  VerifikValuationDetails,
  VerifikValuationMatchedInfo,
  VerifikValuationModelValue,
  VerifikValuationRecord,
  VerifikValuationRuntSource,
} from "./verifik.interfaces";
import {
  asRecord,
  extractNestedName,
  MAX_ALTERNATIVES,
  MAX_MODEL_VALUES,
  parseBoundedScore,
  parsePositiveNumber,
  sanitizeSibgaCertificateUrl,
  toBoundedStr,
} from "./verifik-valuation-parsers.helpers";
import {
  extractFasecoldaValue,
  parseFasecoldaInfo,
  parseFasecoldaValuesByModel,
} from "./verifik-valuation-fasecolda.helpers";

export { sanitizeSibgaCertificateUrl } from "./verifik-valuation-parsers.helpers";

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
