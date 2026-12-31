import type { GarageMotorcycleDocument } from "./schemas/garage-motorcycle.schema";
import {
  normalizeRuntDocumentNumber,
  normalizeRuntDocumentType,
} from "../verifik/verifik-runt.helpers";
import type { VerifikRuntVehicleRecord } from "../verifik/verifik.interfaces";

function parseDateIfValid(val: unknown): Date | null {
  if (typeof val !== "string" || !val.trim()) return null;
  const d = new Date(val);
  return Number.isNaN(d.getTime()) ? null : d;
}

export function extractPlateString(val: unknown): string {
  if (typeof val === "string") {
    return val;
  }
  if (typeof val === "number") {
    return `${val}`;
  }
  return "";
}

export function applyProfileFieldsToMotorcycle(
  moto: GarageMotorcycleDocument,
  p: Record<string, unknown>,
): void {
  const str = (v: unknown) =>
    typeof v === "string" && v.trim() ? v.trim() : undefined;
  moto.brand = str(p.marcaMoto) ?? moto.brand;
  moto.modelLine = str(p.lineaMoto) ?? moto.modelLine;
  moto.year = Number(p.anioMoto) || moto.year || new Date().getFullYear();
  moto.displacementCc = Number(p.cilindraje) || moto.displacementCc || 250;
  moto.color = str(p.colorMoto) ?? moto.color;
  moto.motorcycleType = str(p.tipoMoto) ?? moto.motorcycleType;
  moto.insuranceCompany = str(p.seguroTodoRiesgo) ?? moto.insuranceCompany;
  moto.policyNumber = str(p.polizaNumero) ?? moto.policyNumber;

  const rawDocType =
    str(p.tipoDocumentoPropietario) ??
    str(p.runtDocumentType) ??
    moto.runtDocumentType;
  const docType = normalizeRuntDocumentType(rawDocType);
  const rawHolder =
    str(p.documentoPropietario) ??
    str(p.runtDocumentHolder) ??
    moto.runtDocumentHolder;

  if (rawHolder) {
    moto.runtDocumentHolder = normalizeRuntDocumentNumber(docType, rawHolder);
  }
  moto.runtDocumentType = docType;

  const soat = parseDateIfValid(p.soatVigencia);
  if (soat) moto.soatExpiryDate = soat;

  const rtm = parseDateIfValid(p.tecnomecanicaVigencia);
  if (rtm) moto.rtmExpiryDate = rtm;
}

const PROFILE_MOTO_TYPES = [
  "Scooter",
  "Cub",
  "Naked",
  "Sport",
  "Touring",
  "Adventure / Dual Sport",
  "Cruiser",
  "Chopper",
  "Off-road / Cross",
  "Enduro",
  "Trial",
  "Trialero",
  "Sidecar",
] as const;

function resolveProfileMotoType(
  record: VerifikRuntVehicleRecord,
  existingType: unknown,
): string {
  if (typeof existingType === "string") {
    const trimmed = existingType.trim();
    const matchedExisting = PROFILE_MOTO_TYPES.find(
      (opt) => opt.toLowerCase() === trimmed.toLowerCase(),
    );
    if (matchedExisting) return matchedExisting;
  }
  const hint = `${record.classType ?? ""} ${record.modelLine ?? ""}`
    .trim()
    .toLowerCase();
  const matchedHint = PROFILE_MOTO_TYPES.find((opt) =>
    hint.includes(opt.toLowerCase()),
  );
  return matchedHint ?? "Naked";
}

function mapRuntDocTypeToProfileLabel(rawType: string): string {
  switch (normalizeRuntDocumentType(rawType)) {
    case "CC":
      return "Cédula de Ciudadanía";
    case "CE":
      return "Cédula de Extranjería";
    case "PA":
      return "Pasaporte";
    case "NIT":
      return "NIT";
    default:
      return "Cédula de Ciudadanía";
  }
}

export function buildVerifiedMotoProfile(
  existingMoto: Record<string, unknown>,
  record: VerifikRuntVehicleRecord,
  cleanDocNumber: string,
  cleanDocType: string,
  runtVerified: boolean,
  ownershipVerified: boolean,
): Record<string, unknown> {
  const fallbackDocType =
    typeof existingMoto.tipoDocumentoPropietario === "string" &&
    existingMoto.tipoDocumentoPropietario.trim()
      ? existingMoto.tipoDocumentoPropietario
      : "CC";
  const resolvedDocType = cleanDocType || fallbackDocType;

  let estadoRunt: string;
  if (ownershipVerified) {
    estadoRunt = "ACTIVO";
  } else if (runtVerified) {
    estadoRunt = "TITULAR_TERCERO";
  } else {
    estadoRunt = "PENDIENTE_PROPIETARIO";
  }

  const motoProfile: Record<string, unknown> = {
    ...existingMoto,
    placaMoto: record.plate,
    marcaMoto: record.brand ?? existingMoto.marcaMoto ?? "",
    lineaMoto: record.modelLine ?? existingMoto.lineaMoto ?? "",
    anioMoto: record.year ? String(record.year) : (existingMoto.anioMoto ?? ""),
    cilindraje: record.displacementCc
      ? String(record.displacementCc)
      : (existingMoto.cilindraje ?? ""),
    colorMoto: record.color ?? existingMoto.colorMoto ?? "",
    tipoMoto: resolveProfileMotoType(record, existingMoto.tipoMoto),
    documentoPropietario:
      (runtVerified ? cleanDocNumber : "") ||
      existingMoto.documentoPropietario ||
      "",
    tipoDocumentoPropietario: mapRuntDocTypeToProfileLabel(resolvedDocType),
    verificadaRunt: runtVerified ? "true" : "false",
    verificadaAt: runtVerified ? new Date().toISOString() : undefined,
    estadoRunt,
  };

  if (record.soat?.expiryDate) {
    motoProfile.soatVigencia = String(record.soat.expiryDate).slice(0, 10);
  }
  if (record.rtm?.expiryDate) {
    motoProfile.tecnomecanicaVigencia = String(record.rtm.expiryDate).slice(
      0,
      10,
    );
  }
  return motoProfile;
}

export function applyRuntSyncMetadata(
  moto: GarageMotorcycleDocument,
  record: VerifikRuntVehicleRecord,
  cleanDocNumber: string,
  cleanDocType: string,
  runtVerified: boolean,
): void {
  // H-03: Only mark motorcycle as RUNT verified when document+plate matched (never plate-only).
  moto.isRuntVerified = runtVerified;
  moto.runtVerifiedAt = runtVerified ? new Date() : null;
  if (record.soat?.status) {
    moto.runtSoatStatus = record.soat.status;
  }
  if (record.rtm?.status) {
    moto.runtRtmStatus = record.rtm.status;
  }
  if (runtVerified && cleanDocNumber) {
    moto.runtDocumentHolder = cleanDocNumber;
  }
  if (runtVerified && cleanDocType) {
    moto.runtDocumentType = cleanDocType;
  }
  if (record.rtm?.cdaName) {
    moto.runtCdaName = record.rtm.cdaName;
  }
}

export function applyProfileSyncWithRuntGuard(
  moto: GarageMotorcycleDocument,
  motoProfile: Record<string, unknown>,
  targetPlate: string,
  isNew: boolean,
): void {
  const prevPlate = moto.plate;
  const prevBrand = moto.brand;
  const prevModelLine = moto.modelLine;
  const prevYear = moto.year;
  const prevDisplacementCc = moto.displacementCc;
  const prevColor = moto.color;
  const prevDocHolder = moto.runtDocumentHolder;
  const prevDocType = moto.runtDocumentType;
  const prevSoatMs = moto.soatExpiryDate
    ? new Date(moto.soatExpiryDate).getTime()
    : null;
  const prevRtmMs = moto.rtmExpiryDate
    ? new Date(moto.rtmExpiryDate).getTime()
    : null;

  if (!isNew && moto.plate !== targetPlate) {
    moto.plate = targetPlate;
  }

  applyProfileFieldsToMotorcycle(moto, motoProfile);

  if (isNew || !moto.isRuntVerified) {
    return;
  }

  const nextSoatMs = moto.soatExpiryDate
    ? new Date(moto.soatExpiryDate).getTime()
    : null;
  const nextRtmMs = moto.rtmExpiryDate
    ? new Date(moto.rtmExpiryDate).getTime()
    : null;
  const profileRuntVerified =
    motoProfile.verificadaRunt === "true" ||
    motoProfile.verificadaRunt === true;
  const runtFieldsMutated =
    moto.plate !== prevPlate ||
    moto.brand !== prevBrand ||
    moto.modelLine !== prevModelLine ||
    moto.year !== prevYear ||
    moto.displacementCc !== prevDisplacementCc ||
    moto.color !== prevColor ||
    moto.runtDocumentHolder !== prevDocHolder ||
    moto.runtDocumentType !== prevDocType ||
    nextSoatMs !== prevSoatMs ||
    nextRtmMs !== prevRtmMs;

  if (!profileRuntVerified || runtFieldsMutated) {
    moto.isRuntVerified = false;
    moto.runtVerifiedAt = null;
    moto.runtSoatStatus = null;
    moto.runtRtmStatus = null;
    moto.runtCdaName = null;
  }
}
