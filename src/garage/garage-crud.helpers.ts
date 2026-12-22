import {
  BadRequestException,
  ConflictException,
  Logger,
  NotFoundException,
} from "@nestjs/common";
import { Model } from "mongoose";
import type { GarageMotorcycleDocument } from "./schemas/garage-motorcycle.schema";
import {
  type OdometerLogDocument,
  OdometerSource,
} from "./schemas/odometer-log.schema";
import type { CreateMotorcycleDto } from "./dto/create-motorcycle.dto";
import type { UpdateMotorcycleDto } from "./dto/update-motorcycle.dto";
import type { UpdateOdometerDto } from "./dto/update-odometer.dto";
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

export async function executeCreateMotorcycle(
  motorcycleModel: Model<GarageMotorcycleDocument>,
  odometerModel: Model<OdometerLogDocument>,
  userId: string,
  dto: CreateMotorcycleDto,
  isLegend: boolean,
  logger: Logger,
) {
  const currentCount = await motorcycleModel.countDocuments({ userId });
  if (!isLegend && currentCount >= 1) {
    throw new BadRequestException(
      "Límite de vehículos alcanzado para cuenta gratuita (1 moto). Actualiza a membresía Legend para garaje extendido.",
    );
  }
  if (isLegend && currentCount >= 10) {
    throw new BadRequestException(
      "Has alcanzado el límite máximo de 10 motocicletas para membresía Legend.",
    );
  }

  const normalizedPlate = normalizeGaragePlate(dto.plate);
  if (!normalizedPlate) {
    throw new BadRequestException("La placa proporcionada no es válida");
  }
  const existing = await motorcycleModel.findOne({
    userId,
    plate: normalizedPlate,
  });
  if (existing) {
    throw new ConflictException(
      `Ya tienes una motocicleta registrada con la placa ${normalizedPlate}`,
    );
  }

  const runtDocType = normalizeRuntDocumentType(dto.runtDocumentType);
  const runtDocHolder = dto.runtDocumentHolder?.trim()
    ? normalizeRuntDocumentNumber(runtDocType, dto.runtDocumentHolder)
    : null;

  const newMoto = new motorcycleModel({
    userId,
    brand: dto.brand.trim(),
    modelLine: dto.modelLine.trim(),
    year: dto.year,
    displacementCc: dto.displacementCc,
    plate: normalizedPlate,
    vinOrEngineNumber: dto.vinOrEngineNumber?.trim() ?? null,
    nickname: dto.nickname?.trim() ?? null,
    color: dto.color?.trim() ?? "Negro",
    motorcycleType: dto.motorcycleType?.trim() ?? "Naked",
    usageProfile: dto.usageProfile ?? "daily_urban",
    currentOdometerKm: dto.currentOdometerKm ?? 0,
    odometerLastUpdatedAt: new Date(),
    soatExpiryDate: parseDateOrNull(dto.soatExpiryDate),
    rtmExpiryDate: parseDateOrNull(dto.rtmExpiryDate),
    licenseExpiryDate: parseDateOrNull(dto.licenseExpiryDate),
    insuranceCompany: dto.insuranceCompany?.trim() ?? null,
    policyNumber: dto.policyNumber?.trim() ?? null,
    runtDocumentHolder: runtDocHolder,
    runtDocumentType: runtDocType,
    isPrimary: currentCount === 0,
  });

  let saved: GarageMotorcycleDocument;
  try {
    saved = await newMoto.save();
  } catch (err: unknown) {
    if ((err as { code?: number })?.code === 11000) {
      throw new ConflictException(
        `Ya tienes una motocicleta registrada con la placa ${normalizedPlate}`,
      );
    }
    throw err;
  }

  await odometerModel.create({
    userId,
    motorcycleId: String(saved._id),
    odometerKm: dto.currentOdometerKm ?? 0,
    recordedAt: new Date(),
    source: OdometerSource.MANUAL_QUICK,
  });

  logger.log(`Motorcycle created for user ${userId}: ${saved.plate}`);
  return saved;
}

export async function executeUpdateMotorcycle(
  motorcycleModel: Model<GarageMotorcycleDocument>,
  odometerModel: Model<OdometerLogDocument>,
  userId: string,
  motorcycleId: string,
  dto: UpdateMotorcycleDto,
) {
  const moto = await motorcycleModel.findOne({ _id: motorcycleId, userId });
  if (!moto) {
    throw new NotFoundException("Motocicleta no encontrada");
  }

  applyBasicSpecsUpdates(moto, dto);
  applyOptionalDetailsUpdates(moto, dto);
  applyDocumentDateUpdates(moto, dto);

  if (
    dto.currentOdometerKm !== undefined &&
    dto.currentOdometerKm !== moto.currentOdometerKm
  ) {
    if (
      typeof moto.currentOdometerKm === "number" &&
      dto.currentOdometerKm < moto.currentOdometerKm
    ) {
      throw new BadRequestException(
        "El kilometraje no puede ser menor al registrado actualmente",
      );
    }
    moto.currentOdometerKm = dto.currentOdometerKm;
    moto.odometerLastUpdatedAt = new Date();
    await odometerModel.create({
      userId,
      motorcycleId,
      odometerKm: dto.currentOdometerKm ?? 0,
      recordedAt: new Date(),
      source: OdometerSource.MANUAL_QUICK,
    });
  }

  try {
    return await moto.save();
  } catch (err: unknown) {
    if ((err as { code?: number })?.code === 11000) {
      throw new ConflictException(
        `Ya tienes una motocicleta registrada con la placa ${moto.plate}`,
      );
    }
    throw err;
  }
}

export async function executeUpdateOdometer(
  motorcycleModel: Model<GarageMotorcycleDocument>,
  odometerModel: Model<OdometerLogDocument>,
  userId: string,
  motorcycleId: string,
  dto: UpdateOdometerDto,
) {
  const moto = await motorcycleModel.findOne({ _id: motorcycleId, userId });
  if (!moto) {
    throw new NotFoundException("Motocicleta no encontrada");
  }

  if (dto.odometerKm < moto.currentOdometerKm) {
    throw new BadRequestException(
      `El nuevo kilometraje (${dto.odometerKm} km) no puede ser inferior al registrado previamente (${moto.currentOdometerKm} km)`,
    );
  }

  moto.currentOdometerKm = dto.odometerKm;
  moto.odometerLastUpdatedAt = new Date();
  await moto.save();

  // AUD-M08: Force server-authoritative manual source and null referenceId on user odometer updates.
  const log = await odometerModel.create({
    userId,
    motorcycleId,
    odometerKm: dto.odometerKm,
    recordedAt: new Date(),
    source: OdometerSource.MANUAL_QUICK,
    referenceId: null,
  });

  return {
    success: true,
    currentOdometerKm: moto.currentOdometerKm,
    odometerLastUpdatedAt: moto.odometerLastUpdatedAt,
    logId: log._id,
  };
}
