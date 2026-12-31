import {
  BadRequestException,
  NotFoundException,
  ServiceUnavailableException,
} from "@nestjs/common";
import type { Model } from "mongoose";
import type { GarageMotorcycleDocument } from "./schemas/garage-motorcycle.schema";
import type { MaintenanceLogDocument } from "./schemas/maintenance-log.schema";
import {
  OdometerSource,
  type OdometerLogDocument,
} from "./schemas/odometer-log.schema";
import {
  FuelType,
  RiderLoadType,
  RidingCondition,
  type FuelLogDocument,
} from "./schemas/fuel-log.schema";
import type { CreateFuelLogDto } from "./dto/fuel-log.dto";
import {
  computeFuelAndTcoAnalytics,
  resolveFuelAmounts,
} from "./garage-fuel.helpers";

const MAX_FUEL_LOGS_PER_MOTO = 1_000;

export interface FuelOpsModels {
  motorcycleModel: Model<GarageMotorcycleDocument>;
  maintenanceModel: Model<MaintenanceLogDocument>;
  odometerModel: Model<OdometerLogDocument>;
  fuelLogModel?: Model<FuelLogDocument>;
}

export async function executeCreateFuelLog(
  models: FuelOpsModels,
  userId: string,
  motorcycleId: string,
  dto: CreateFuelLogDto,
) {
  if (!models.fuelLogModel) {
    throw new ServiceUnavailableException(
      "Módulo de tanqueos no disponible en este entorno.",
    );
  }
  const moto = await models.motorcycleModel.findOne({
    _id: motorcycleId,
    userId,
  });
  if (!moto) throw new NotFoundException("Motocicleta no encontrada");

  const existingFuelCount = await models.fuelLogModel.countDocuments({
    userId,
    motorcycleId,
  });
  if (existingFuelCount >= MAX_FUEL_LOGS_PER_MOTO) {
    throw new BadRequestException(
      `Has alcanzado el límite de ${MAX_FUEL_LOGS_PER_MOTO} tanqueos registrados para esta motocicleta.`,
    );
  }

  const { gallons, pricePerGallonCop, totalCostCop } = resolveFuelAmounts({
    gallons: dto.gallons,
    pricePerGallonCop: dto.pricePerGallonCop,
    totalCostCop: dto.totalCostCop,
  });

  const parsedDate = dto.date ? new Date(dto.date) : new Date();
  if (Number.isNaN(parsedDate.getTime())) {
    throw new BadRequestException("Fecha de tanqueo inválida.");
  }

  const previousFuel = await models.fuelLogModel
    .findOne({ userId, motorcycleId, odometerKm: { $lte: dto.odometerKm } })
    .sort({ odometerKm: -1, date: -1 })
    .lean();
  const tripKm =
    previousFuel && dto.odometerKm > previousFuel.odometerKm
      ? dto.odometerKm - previousFuel.odometerKm
      : null;

  const created = await models.fuelLogModel.create({
    userId,
    motorcycleId,
    date: parsedDate,
    odometerKm: dto.odometerKm,
    tripKm,
    fuelType: dto.fuelType ?? FuelType.CORRIENTE,
    gallons,
    pricePerGallonCop,
    totalCostCop,
    isFullTank: dto.isFullTank ?? true,
    stationBrand: dto.stationBrand?.trim() || "Otra",
    stationName: dto.stationName?.trim() || null,
    municipality: dto.municipality?.trim() || null,
    department: dto.department?.trim() || null,
    lat: typeof dto.lat === "number" ? dto.lat : null,
    lng: typeof dto.lng === "number" ? dto.lng : null,
    ridingCondition: dto.ridingCondition ?? RidingCondition.MIXED,
    loadType: dto.loadType ?? RiderLoadType.SOLO,
    usedAdditive: Boolean(dto.usedAdditive),
    notes: dto.notes?.trim() ?? "",
  });

  if (dto.odometerKm > (moto.currentOdometerKm ?? 0)) {
    moto.currentOdometerKm = dto.odometerKm;
    moto.odometerLastUpdatedAt = new Date();
    await moto.save();
    await models.odometerModel.create({
      userId,
      motorcycleId,
      odometerKm: dto.odometerKm,
      recordedAt: parsedDate,
      source: OdometerSource.MANUAL_QUICK,
      referenceId: String(created._id),
    });
  }

  const [allFuel, allMaint] = await Promise.all([
    models.fuelLogModel
      .find({ userId, motorcycleId })
      .sort({ date: -1, odometerKm: -1 })
      .limit(250)
      .lean(),
    models.maintenanceModel
      .find({ motorcycleId })
      .sort({ date: -1 })
      .limit(200)
      .lean(),
  ]);

  return {
    success: true,
    fuelLog: created,
    analytics: computeFuelAndTcoAnalytics(allFuel, allMaint, moto),
  };
}

export async function executeListFuelLogs(
  models: Pick<
    FuelOpsModels,
    "motorcycleModel" | "maintenanceModel" | "fuelLogModel"
  >,
  userId: string,
  motorcycleId: string,
) {
  if (!models.fuelLogModel) {
    return { fuelLogs: [], analytics: null };
  }
  const moto = await models.motorcycleModel
    .findOne({ _id: motorcycleId, userId })
    .lean();
  if (!moto) throw new NotFoundException("Motocicleta no encontrada");

  const [fuelLogs, maintLogs] = await Promise.all([
    models.fuelLogModel
      .find({ userId, motorcycleId })
      .sort({ date: -1, odometerKm: -1 })
      .limit(250)
      .lean(),
    models.maintenanceModel
      .find({ motorcycleId })
      .sort({ date: -1 })
      .limit(200)
      .lean(),
  ]);

  return {
    fuelLogs,
    analytics: computeFuelAndTcoAnalytics(fuelLogs, maintLogs, moto),
  };
}

export async function executeDeleteFuelLog(
  fuelLogModel: Model<FuelLogDocument> | undefined,
  userId: string,
  motorcycleId: string,
  fuelLogId: string,
) {
  if (!fuelLogModel) {
    throw new NotFoundException("Registro de tanqueo no encontrado");
  }
  const deleted = await fuelLogModel.findOneAndDelete({
    _id: fuelLogId,
    userId,
    motorcycleId,
  });
  if (!deleted) {
    throw new NotFoundException("Registro de tanqueo no encontrado");
  }
  return { success: true, message: "Tanqueo eliminado" };
}
