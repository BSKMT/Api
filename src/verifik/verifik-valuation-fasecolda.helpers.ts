import type {
  VerifikValuationFasecoldaInfo,
  VerifikValuationModelValue,
} from "./verifik.interfaces";
import {
  asRecord,
  MAX_MODEL_VALUES,
  MAX_PENALTIES,
  parseBoundedScore,
  parsePositiveNumber,
  parseRoundedPositiveNumber,
  parseSiNoBoolean,
  scaleFasecoldaThousandsToCop,
  toBoundedStr,
  toMeaningfulSpecStr,
} from "./verifik-valuation-parsers.helpers";

export function parseFasecoldaValuesByModel(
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

export function parseFasecoldaInfo(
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

export function extractFasecoldaValue(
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
