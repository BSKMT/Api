import { NotFoundException } from "@nestjs/common";
import { Model } from "mongoose";
import type { GarageMotorcycleDocument } from "./schemas/garage-motorcycle.schema";
import type { MaintenanceLogDocument } from "./schemas/maintenance-log.schema";
import type { OdometerLogDocument } from "./schemas/odometer-log.schema";
import type { AlliedWorkshopDocument } from "./schemas/allied-workshop.schema";
import type { FuelLogDocument } from "./schemas/fuel-log.schema";
import type { EventRegistrationDocument } from "../events/schemas/event-registration.schema";
import type { EventDocument } from "../events/schemas/event.schema";
import type { OrderDocument } from "../shop/schemas/order.schema";
import type { UsersService } from "../users/users.service";
import { ALLIED_WORKSHOPS } from "./garage.constants";
import { isActiveLegendMember } from "../common/utils/membership-access.util";
import {
  buildEmptyDashboardResponse,
  autoSeedFromProfile,
  calculateClubTelemetry,
  calculateOdometerEstimation,
  buildDocumentAlerts,
  type OdometerEstimationResult,
  type DocumentAlertItem,
} from "./garage-telemetry.helpers";
import {
  calculatePredictiveHealth,
  generateAlliedVouchers,
  calculateTcoAndMarketValue,
  type PredictiveHealthResult,
  type AlliedVoucherItem,
  type TcoResult,
} from "./garage-health.helpers";
import {
  computeFuelAndTcoAnalytics,
  computeSixPillarBikeHealth,
} from "./garage-fuel.helpers";
import {
  evaluateFullVerifikCooldown,
  evaluateSimitCooldown,
} from "./verifik-cooldown.helpers";
import { evaluatePicoYPlacaForCity } from "./pico-y-placa-colombia.helpers";
import { MaintenanceType } from "./schemas/maintenance-log.schema";
import { hasPartIntervention } from "./garage-calc.helpers";

export interface GarageDashboardModels {
  motorcycleModel: Model<GarageMotorcycleDocument>;
  maintenanceModel: Model<MaintenanceLogDocument>;
  odometerModel: Model<OdometerLogDocument>;
  eventRegistrationModel: Model<EventRegistrationDocument>;
  orderModel: Model<OrderDocument>;
  alliedWorkshopModel?: Model<AlliedWorkshopDocument>;
  eventModel?: Model<EventDocument>;
  fuelLogModel?: Model<FuelLogDocument>;
}

export async function executeGetDashboard(
  models: GarageDashboardModels,
  usersService: UsersService,
  userId: string,
  targetMotorcycleId?: string,
) {
  const {
    motorcycleModel,
    maintenanceModel,
    odometerModel,
    eventRegistrationModel,
    orderModel,
    alliedWorkshopModel,
    eventModel,
    fuelLogModel,
  } = models;
  const user = await usersService.findById(userId);
  if (!user) {
    throw new NotFoundException("Usuario no encontrado");
  }

  const isLegend = isActiveLegendMember(user);

  let motorcycles = await motorcycleModel
    .find({ userId })
    .sort({ isPrimary: -1, createdAt: 1 })
    .lean();

  if (motorcycles.length === 0) {
    await autoSeedFromProfile(motorcycleModel, odometerModel, user, userId);
    motorcycles = await motorcycleModel
      .find({ userId })
      .sort({ isPrimary: -1, createdAt: 1 })
      .lean();
  }

  if (motorcycles.length === 0) {
    return buildEmptyDashboardResponse(isLegend);
  }

  const activeMoto = targetMotorcycleId
    ? (motorcycles.find((m) => String(m._id) === targetMotorcycleId) ??
      motorcycles[0])
    : motorcycles[0];

  const motoId = String(activeMoto._id);

  const telemetry = await calculateClubTelemetry(
    eventRegistrationModel,
    orderModel,
    userId,
    eventModel,
  );
  const [maintenanceLogs, odometerLogs, dbWorkshops, fuelLogs] =
    await Promise.all([
      maintenanceModel
        .find({ motorcycleId: motoId })
        .sort({ date: -1 })
        .limit(200)
        .lean(),
      odometerModel
        .find({ motorcycleId: motoId })
        .sort({ recordedAt: -1 })
        .limit(10)
        .lean(),
      alliedWorkshopModel
        ? alliedWorkshopModel
            .find({ isActive: true })
            .select("-__v")
            .limit(100)
            .lean()
            .exec()
        : Promise.resolve([]),
      fuelLogModel
        ? fuelLogModel
            .find({ motorcycleId: motoId, userId })
            .sort({ date: -1, odometerKm: -1 })
            .limit(250)
            .lean()
        : Promise.resolve([]),
    ]);

  const activeWorkshops =
    dbWorkshops && dbWorkshops.length > 0 ? dbWorkshops : ALLIED_WORKSHOPS;

  const odoData: OdometerEstimationResult = calculateOdometerEstimation(
    activeMoto,
    odometerLogs,
  );
  const predictiveHealth: PredictiveHealthResult = calculatePredictiveHealth(
    activeMoto,
    odoData.intelligentEstimatedKm,
    odoData.inferredDailyRate,
    maintenanceLogs,
    isLegend,
  );
  const defaultWorkshopName =
    activeWorkshops[0]?.name ?? "BSK Central Performance";
  const alliedVouchers: AlliedVoucherItem[] = generateAlliedVouchers(
    activeMoto,
    isLegend,
    predictiveHealth,
    defaultWorkshopName,
  );
  const tco: TcoResult = calculateTcoAndMarketValue(
    activeMoto,
    odoData.intelligentEstimatedKm,
    maintenanceLogs,
  );
  const fuelAnalytics = computeFuelAndTcoAnalytics(
    fuelLogs,
    maintenanceLogs,
    activeMoto,
  );
  const hasOilLog = maintenanceLogs.some((m) =>
    hasPartIntervention(m, MaintenanceType.OIL_CHANGE, ["aceite"]),
  );
  const bikeHealth = computeSixPillarBikeHealth({
    soatExpiryDate: activeMoto.soatExpiryDate,
    rtmExpiryDate: activeMoto.rtmExpiryDate,
    licenseExpiryDate: activeMoto.licenseExpiryDate,
    finesCount: activeMoto.finesCount,
    finesStatus: activeMoto.finesStatus,
    finesLastCheckedAt: activeMoto.finesLastCheckedAt,
    currentOdometerKm: activeMoto.currentOdometerKm,
    oilLifePercent: predictiveHealth.oilLifePercent,
    hasOilLog,
  });
  const userContact =
    (user.profile?.["datos-contacto"] as Record<string, unknown> | undefined) ??
    null;
  const fallbackCity =
    typeof userContact?.ciudad === "string" && userContact.ciudad.trim()
      ? userContact.ciudad.trim()
      : "Bogotá";
  const picoYPlaca = evaluatePicoYPlacaForCity({
    plate: activeMoto.plate,
    municipality: activeMoto.picoYPlacaCity ?? fallbackCity,
    department: activeMoto.picoYPlacaDepartment ?? null,
  });
  const verifikCooldown = {
    fullDiagnostic: evaluateFullVerifikCooldown(activeMoto),
    simit: evaluateSimitCooldown(activeMoto),
  };
  const userLegalProfile =
    (user.profile?.["documentacion-legal"] as
      Record<string, unknown> | undefined) ?? null;
  const documentAlerts: DocumentAlertItem[] = buildDocumentAlerts(
    activeMoto,
    userLegalProfile,
  );

  return {
    hasVehicles: true,
    motorcycles,
    activeMotorcycle: activeMoto,
    telemetry: {
      currentOdometerKm: odoData.currentBaseKm,
      intelligentEstimatedKm: odoData.intelligentEstimatedKm,
      daysSinceLastUpdate: odoData.daysSinceLastUpdate,
      estimatedKmIncrement: odoData.estimatedKmIncrement,
      inferredDailyRate: odoData.inferredDailyRate,
      totalClubRideKm: telemetry.totalClubRideKm,
      completedRidesCount: telemetry.confirmedRidesCount,
      platformOrdersCount: telemetry.platformOrdersCount,
      lastCheckInDate: odoData.lastUpdateDate,
    },
    predictiveHealth: predictiveHealth.report,
    tco: {
      ...tco,
      totalFuelSpent: fuelAnalytics.totalFuelSpentCop,
      realTotalCostPerKm: fuelAnalytics.realTotalCostPerKmCop ?? tco.costPerKm,
    },
    bikeHealth,
    fuelLogs,
    fuelAnalytics,
    picoYPlaca,
    verifikCooldown,
    documentAlerts,
    maintenanceLogs,
    alliedWorkshops: activeWorkshops,
    alliedVouchers,
    tierLimits: {
      isLegend,
      maxVehicles: isLegend ? 10 : 1,
      hasFullPredictiveWear: isLegend,
      hasCertifiedServiceBook: isLegend,
      hasDirectAlliedDiscounts: isLegend,
    },
  };
}
