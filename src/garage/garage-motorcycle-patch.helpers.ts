import { BadRequestException } from "@nestjs/common";
import type { GarageMotorcycleDocument } from "./schemas/garage-motorcycle.schema";
import type { UpdateMotorcycleDto } from "./dto/update-motorcycle.dto";
import { parseDateOrNull } from "./garage-calc.helpers";
import {
  normalizeRuntDocumentType,
  normalizeRuntDocumentNumber,
} from "../verifik/verifik-runt.helpers";

export function normalizeGaragePlate(plate: string): string {
  return plate
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "");
}

function clearRuntVerificationFlags(moto: GarageMotorcycleDocument): void {
  moto.isRuntVerified = false;
  moto.runtVerifiedAt = null;
  moto.runtSoatStatus = null;
  moto.runtRtmStatus = null;
}

function clearAllPlateDiagnostics(moto: GarageMotorcycleDocument): void {
  clearRuntVerificationFlags(moto);
  moto.runtCdaName = null;
  moto.chassisNumber = null;
  moto.engineNumber = null;
  moto.fasecoldaCode = null;
  moto.fasecoldaValue = null;
  moto.sibgaValuation = null;
  moto.valuationDetails = null;
  moto.finesCount = 0;
  moto.finesTotalAmount = 0;
  moto.finesStatus = null;
  moto.finesLastCheckedAt = null;
  moto.finesDetails = [];
  moto.taxesStatus = null;
  moto.taxesPendingYears = [];
  moto.sinisterCount = 0;
  moto.sinisterStatus = null;
  moto.sinisterDetails = [];
  moto.fullDiagnosticLastSyncedAt = null;
}

function areDatesEqual(
  current: Date | null | undefined,
  next: Date | null,
): boolean {
  if (!current && !next) return true;
  if (!current || !next) return false;
  return new Date(current).getTime() === next.getTime();
}

function applyTrackedTrimmedSpec(
  moto: GarageMotorcycleDocument,
  key: "brand" | "modelLine" | "color",
  rawValue: string | undefined,
): boolean {
  if (rawValue === undefined) return false;
  const next = rawValue.trim();
  const changed = next !== moto[key];
  moto[key] = next;
  return changed;
}

function applyTrackedNumericSpec(
  moto: GarageMotorcycleDocument,
  key: "year" | "displacementCc",
  rawValue: number | undefined,
): boolean {
  if (rawValue === undefined) return false;
  const changed = rawValue !== moto[key];
  moto[key] = rawValue;
  return changed;
}

function applyTrackedNullableText(
  moto: GarageMotorcycleDocument,
  key: "vinOrEngineNumber" | "insuranceCompany" | "policyNumber",
  rawValue: string | null | undefined,
): boolean {
  if (rawValue === undefined) return false;
  const next = rawValue?.trim() || null;
  const changed = next !== (moto[key] ?? null);
  moto[key] = next;
  return changed;
}

export function applyBasicSpecsUpdates(
  moto: GarageMotorcycleDocument,
  dto: UpdateMotorcycleDto,
): void {
  let runtAuthoritativeEdited = false;

  if (applyTrackedTrimmedSpec(moto, "brand", dto.brand)) {
    runtAuthoritativeEdited = true;
  }
  if (applyTrackedTrimmedSpec(moto, "modelLine", dto.modelLine)) {
    runtAuthoritativeEdited = true;
  }
  if (applyTrackedNumericSpec(moto, "year", dto.year)) {
    runtAuthoritativeEdited = true;
  }
  if (applyTrackedNumericSpec(moto, "displacementCc", dto.displacementCc)) {
    runtAuthoritativeEdited = true;
  }
  if (dto.plate !== undefined) {
    const newPlate = normalizeGaragePlate(dto.plate);
    if (!newPlate) {
      throw new BadRequestException("La placa proporcionada no es válida");
    }
    if (newPlate !== moto.plate) {
      moto.plate = newPlate;
      clearAllPlateDiagnostics(moto);
      runtAuthoritativeEdited = false;
    }
  }
  if (applyTrackedTrimmedSpec(moto, "color", dto.color)) {
    runtAuthoritativeEdited = true;
  }
  if (dto.motorcycleType !== undefined) {
    moto.motorcycleType = dto.motorcycleType.trim();
  }
  if (dto.usageProfile !== undefined) {
    moto.usageProfile = dto.usageProfile;
  }

  if (runtAuthoritativeEdited) {
    clearRuntVerificationFlags(moto);
  }
}

export function applyOptionalDetailsUpdates(
  moto: GarageMotorcycleDocument,
  dto: UpdateMotorcycleDto,
): void {
  let runtAuthoritativeEdited = false;

  if (
    applyTrackedNullableText(moto, "vinOrEngineNumber", dto.vinOrEngineNumber)
  ) {
    runtAuthoritativeEdited = true;
  }
  if (dto.nickname !== undefined) {
    moto.nickname = dto.nickname?.trim() ?? null;
  }
  if (
    applyTrackedNullableText(moto, "insuranceCompany", dto.insuranceCompany)
  ) {
    runtAuthoritativeEdited = true;
  }
  if (applyTrackedNullableText(moto, "policyNumber", dto.policyNumber)) {
    runtAuthoritativeEdited = true;
  }
  if (dto.runtDocumentType !== undefined) {
    const next = normalizeRuntDocumentType(dto.runtDocumentType);
    if (next !== (moto.runtDocumentType ?? null)) {
      runtAuthoritativeEdited = true;
    }
    moto.runtDocumentType = next;
  }
  if (dto.runtDocumentHolder !== undefined) {
    const next = dto.runtDocumentHolder?.trim()
      ? normalizeRuntDocumentNumber(
          moto.runtDocumentType,
          dto.runtDocumentHolder,
        )
      : null;
    if (next !== (moto.runtDocumentHolder ?? null)) {
      runtAuthoritativeEdited = true;
    }
    moto.runtDocumentHolder = next;
  }

  if (runtAuthoritativeEdited) {
    clearRuntVerificationFlags(moto);
  }
}

export function applyDocumentDateUpdates(
  moto: GarageMotorcycleDocument,
  dto: UpdateMotorcycleDto,
): void {
  if (dto.soatExpiryDate !== undefined) {
    const nextSoat = parseDateOrNull(dto.soatExpiryDate);
    if (!areDatesEqual(moto.soatExpiryDate, nextSoat)) {
      clearRuntVerificationFlags(moto);
    }
    moto.soatExpiryDate = nextSoat;
  }
  if (dto.rtmExpiryDate !== undefined) {
    const nextRtm = parseDateOrNull(dto.rtmExpiryDate);
    if (!areDatesEqual(moto.rtmExpiryDate, nextRtm)) {
      clearRuntVerificationFlags(moto);
      moto.runtCdaName = null;
    }
    moto.rtmExpiryDate = nextRtm;
  }
  if (dto.licenseExpiryDate !== undefined) {
    moto.licenseExpiryDate = parseDateOrNull(dto.licenseExpiryDate);
  }
  if (dto.allRiskExpiryDate !== undefined) {
    moto.allRiskExpiryDate = parseDateOrNull(dto.allRiskExpiryDate);
  }
  if (dto.allRiskInsurer !== undefined) {
    moto.allRiskInsurer = dto.allRiskInsurer?.trim() || null;
  }
  if (dto.allRiskPolicyNumber !== undefined) {
    moto.allRiskPolicyNumber = dto.allRiskPolicyNumber?.trim() || null;
  }
  if (dto.allRiskAssistancePhone !== undefined) {
    moto.allRiskAssistancePhone = dto.allRiskAssistancePhone?.trim() || null;
  }
  if (dto.picoYPlacaDepartment !== undefined) {
    moto.picoYPlacaDepartment = dto.picoYPlacaDepartment?.trim() || null;
  }
  if (dto.picoYPlacaCity !== undefined) {
    moto.picoYPlacaCity = dto.picoYPlacaCity?.trim() || null;
  }
  if (dto.tankCapacityGallons !== undefined) {
    moto.tankCapacityGallons = dto.tankCapacityGallons;
  }
}
