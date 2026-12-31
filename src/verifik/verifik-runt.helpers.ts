import type { VerifikRuntVehicleRecord } from "./verifik.interfaces";
import {
  asRecord,
  extractFirstObject,
  numOrNull,
  strOrNull,
} from "./verifik-runt-document.helpers";
import { extractRtm, extractSoat } from "./verifik-runt-policies.helpers";

export {
  RUNT_VEHICLE_ALLOWED_DOC_TYPES,
  RUNT_DRIVER_ALLOWED_DOC_TYPES,
  BOGOTA_TAX_ALLOWED_DOC_TYPES,
  SIMIT_ALLOWED_DOC_TYPES,
  normalizeRuntDate,
  extractFirstObject,
  normalizeRuntDocumentType,
  normalizeRuntDocumentNumber,
} from "./verifik-runt-document.helpers";
export { extractSoat, extractRtm } from "./verifik-runt-policies.helpers";

function pickString(
  sources: Record<string, unknown>[],
  keys: string[],
): string | null {
  for (const src of sources) {
    for (const key of keys) {
      const value = strOrNull(src[key]);
      if (value) return value;
    }
  }
  return null;
}

function pickNumber(
  sources: Record<string, unknown>[],
  keys: string[],
): number | null {
  for (const src of sources) {
    for (const key of keys) {
      const value = numOrNull(src[key]);
      if (value !== null) return value;
    }
  }
  return null;
}

export function normalizeRuntVehicle(
  data: Record<string, unknown> | unknown[],
  id: unknown,
  fallbackPlate: string,
): VerifikRuntVehicleRecord {
  const d = extractFirstObject(data) ?? asRecord(data);
  const unwrapped =
    d.data && typeof d.data === "object" && !Array.isArray(d.data)
      ? (d.data as Record<string, unknown>)
      : d;

  // Support ALL official Verifik RUNT response shapes:
  // - /v2/co/runt/vehicle-by-plate & /vehicle-by-plate-only -> informacionGeneral + datosTecnicos
  // - /v2/co/runt/vehiculo (basic) -> vehicle
  // - /v2/co/runt/vehiculo (SOAT/RTM variant) -> vehicleInformation + soat + techReview
  // - /v2/co/runt/vehiculo/owners -> top-level plate/brand/line/model
  const infoGen = asRecord(unwrapped.informacionGeneral);
  const vehicleBlock = asRecord(unwrapped.vehicle);
  const vehicleInfo = asRecord(unwrapped.vehicleInformation);
  const datosTec = asRecord(unwrapped.datosTecnicos);

  const generalSources = [
    infoGen,
    vehicleBlock,
    vehicleInfo,
    unwrapped,
    datosTec,
  ];
  const techSources = [datosTec, infoGen, vehicleBlock, unwrapped, vehicleInfo];

  const plate =
    pickString(generalSources, ["noPlaca", "placa", "plate"]) ?? fallbackPlate;
  const brand = pickString(generalSources, ["marca", "brand"]);
  const modelLine = pickString(generalSources, ["linea", "line", "modelLine"]);
  const year = pickNumber(generalSources, ["modelo", "model", "year"]);
  // Verifik/RUNT uses the official spelling "cilidraje" (missing 'n') in informacionGeneral
  const displacementCc = pickNumber(techSources, [
    "cilidraje",
    "cilindraje",
    "cilindrada",
    "displacementCc",
  ]);
  const color = pickString(generalSources, ["color"]);
  const serviceType = pickString(generalSources, [
    "tipoServicio",
    "servicio",
    "serviceType",
  ]);
  const classType = pickString(generalSources, [
    "claseVehiculo",
    "clasificacion",
    "clase",
    "classType",
  ]);
  const engineNumber = pickString(techSources, [
    "noMotor",
    "numeroMotor",
    "engineNumber",
  ]);
  const vinOrChassis = pickString(techSources, [
    "noVin",
    "noChasis",
    "numeroChasis",
    "vin",
    "chasis",
  ]);

  const rawSoat =
    unwrapped.soat ??
    unwrapped.polizaSoat ??
    infoGen.soat ??
    vehicleBlock.soat ??
    unwrapped.soats ??
    infoGen.soats;

  const rawRtm =
    unwrapped.tecnoMecanica ??
    unwrapped.techReview ??
    unwrapped.tecnomecanica ??
    unwrapped.rtm ??
    unwrapped.revisionTecnicomecanica ??
    infoGen.tecnoMecanica ??
    vehicleBlock.tecnoMecanica ??
    infoGen.rtm;

  return {
    plate,
    brand,
    modelLine,
    year,
    displacementCc,
    color,
    serviceType,
    classType,
    engineNumber,
    vinOrChassis,
    soat: extractSoat(rawSoat),
    rtm: extractRtm(rawRtm),
    verifikId: strOrNull(id),
  };
}
