import { BadRequestException, NotFoundException } from "@nestjs/common";
import { Types, type Model } from "mongoose";
import type { GarageMotorcycleDocument } from "./schemas/garage-motorcycle.schema";
import type { MaintenanceLogDocument } from "./schemas/maintenance-log.schema";
import type { OdometerLogDocument } from "./schemas/odometer-log.schema";
import {
  EventStatus,
  type EventDocument,
} from "../events/schemas/event.schema";
import type { TripCheckDto } from "./dto/fuel-log.dto";
import { evaluatePicoYPlacaForCity } from "./pico-y-placa-colombia.helpers";
import { evaluateTripReadiness } from "./garage-trip-check.helpers";
import { calculatePredictiveHealth } from "./garage-health.helpers";
import { calculateOdometerEstimation } from "./garage-telemetry.helpers";

export interface TripOpsModels {
  motorcycleModel: Model<GarageMotorcycleDocument>;
  maintenanceModel: Model<MaintenanceLogDocument>;
  odometerModel: Model<OdometerLogDocument>;
  eventModel: Model<EventDocument>;
}

export async function executeEvaluatePicoYPlacaForUser(
  motorcycleModel: Model<GarageMotorcycleDocument>,
  userId: string,
  params: {
    motorcycleId?: string;
    plate?: string;
    municipality?: string;
    department?: string;
  },
) {
  let plate = params.plate?.trim().toUpperCase() ?? "";
  let municipality = params.municipality?.trim() ?? "";
  let department = params.department?.trim() ?? "";

  if (!plate) {
    if (params.motorcycleId && !Types.ObjectId.isValid(params.motorcycleId)) {
      throw new BadRequestException("ID de motocicleta inválido.");
    }
    const moto = params.motorcycleId
      ? await motorcycleModel
          .findOne({ _id: params.motorcycleId, userId })
          .lean()
      : await motorcycleModel
          .findOne({ userId })
          .sort({ isPrimary: -1, createdAt: 1 })
          .lean();
    if (moto) {
      plate = moto.plate;
      municipality = municipality || moto.picoYPlacaCity || "Bogotá";
      department = department || moto.picoYPlacaDepartment || "";
    }
  }

  return evaluatePicoYPlacaForCity({
    plate,
    municipality: municipality || "Bogotá",
    department: department || null,
  });
}

function parseTripDateRange(dto: TripCheckDto): { dep: Date; ret: Date } {
  const dep = new Date(dto.departureDate);
  const ret = new Date(dto.returnDate);
  if (Number.isNaN(dep.getTime()) || Number.isNaN(ret.getTime())) {
    throw new BadRequestException("Fechas de salida y regreso inválidas.");
  }
  if (ret.getTime() < dep.getTime()) {
    throw new BadRequestException(
      "La fecha de regreso no puede ser anterior a la de salida.",
    );
  }
  return { dep, ret };
}

async function resolveTripContextFromEvent(
  eventModel: Model<EventDocument>,
  dto: TripCheckDto,
): Promise<{
  eventTitle: string | null;
  destinationMunicipality: string | null;
  destinationDepartment: string | null;
  distanceKm: number | null;
}> {
  let eventTitle: string | null = null;
  let destinationMunicipality = dto.destinationMunicipality?.trim() || null;
  const destinationDepartment = dto.destinationDepartment?.trim() || null;
  let distanceKm = dto.distanceKm ?? null;

  const slug = dto.eventSlug?.trim();
  if (!slug) {
    return {
      eventTitle,
      destinationMunicipality,
      destinationDepartment,
      distanceKm,
    };
  }

  // SEC-02: Only expose published/completed public events in pre-trip lookup (never drafts/cancelled).
  const ev = await eventModel
    .findOne({
      slug,
      status: { $in: [EventStatus.PUBLISHED, EventStatus.COMPLETED] },
    })
    .lean();
  if (!ev) {
    return {
      eventTitle,
      destinationMunicipality,
      destinationDepartment,
      distanceKm,
    };
  }

  const evRecord = ev as unknown as Record<string, unknown>;
  eventTitle = typeof evRecord.title === "string" ? evRecord.title : null;
  if (!destinationMunicipality && typeof evRecord.location === "string") {
    destinationMunicipality = evRecord.location;
  }
  if (!distanceKm && typeof evRecord.distanceKm === "number") {
    distanceKm = evRecord.distanceKm;
  }
  return {
    eventTitle,
    destinationMunicipality,
    destinationDepartment,
    distanceKm,
  };
}

export async function executeRunTripCheck(
  models: TripOpsModels,
  userId: string,
  motorcycleId: string,
  dto: TripCheckDto,
) {
  const moto = await models.motorcycleModel
    .findOne({ _id: motorcycleId, userId })
    .lean();
  if (!moto) throw new NotFoundException("Motocicleta no encontrada");

  const { dep, ret } = parseTripDateRange(dto);
  const [tripCtx, maintLogs, odoLogs] = await Promise.all([
    resolveTripContextFromEvent(models.eventModel, dto),
    models.maintenanceModel
      .find({ motorcycleId })
      .sort({ date: -1 })
      .limit(100)
      .lean(),
    models.odometerModel
      .find({ motorcycleId })
      .sort({ recordedAt: -1 })
      .limit(10)
      .lean(),
  ]);

  const odoEst = calculateOdometerEstimation(moto, odoLogs);
  const health = calculatePredictiveHealth(
    moto,
    odoEst.intelligentEstimatedKm,
    odoEst.inferredDailyRate,
    maintLogs,
    true,
  );

  return evaluateTripReadiness({
    moto,
    oilRemainingKm: health.oilRemainingKm,
    departureDate: dep,
    returnDate: ret,
    destinationDepartment: tripCtx.destinationDepartment,
    destinationMunicipality: tripCtx.destinationMunicipality,
    distanceKm: tripCtx.distanceKm,
    eventTitle: tripCtx.eventTitle,
  });
}
