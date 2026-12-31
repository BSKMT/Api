import { BadRequestException } from "@nestjs/common";
import {
  FuelType,
  RiderLoadType,
  RidingCondition,
} from "./schemas/fuel-log.schema";
import type {
  FuelAnalyticsSummary,
  FuelLogLike,
  FuelPricePoint,
  MaintenanceLogLike,
  NullableDateValue,
} from "./garage-fuel.types";
import {
  buildBreakdown,
  buildMonthlyCostBuckets,
  buildStationRanking,
  computeWeeklyStreak,
  extractFullToFullSegments,
  round1,
  round2,
} from "./garage-fuel-analytics.helpers";

export type {
  FuelLogLike,
  MaintenanceLogLike,
  MonthlyCostBucket,
  BreakdownEfficiencyRow,
  StationRankingRow,
  FuelPricePoint,
  WeeklyStreakSummary,
  FuelAnalyticsSummary,
  BikeHealthPillar,
  BikeHealthSummary,
} from "./garage-fuel.types";
export { computeSixPillarBikeHealth } from "./garage-bike-health.helpers";

const LITERS_PER_GALLON = 3.78541;

const FUEL_LABELS: Record<string, string> = {
  [FuelType.CORRIENTE]: "Corriente",
  [FuelType.EXTRA]: "Extra",
  [FuelType.MEZCLA]: "Mezcla",
  [FuelType.ELECTRICA]: "Eléctrica",
};

const CONDITION_LABELS: Record<string, string> = {
  [RidingCondition.CITY_TRAFFIC]: "Ciudad / Trancón",
  [RidingCondition.HIGHWAY]: "Carretera",
  [RidingCondition.MIXED]: "Mixto",
  [RidingCondition.MOUNTAIN]: "Montaña / Altura",
};

const LOAD_LABELS: Record<string, string> = {
  [RiderLoadType.SOLO]: "Solo piloto",
  [RiderLoadType.PASSENGER]: "Con parrillero",
  [RiderLoadType.LUGGAGE]: "Con equipaje",
  [RiderLoadType.PASSENGER_LUGGAGE]: "Parrillero + equipaje",
};

/**
 * Resolves the 3-way Colombian fuel triangle (`gallons`, `pricePerGallonCop`, `totalCostCop`).
 * Any 2 positive fields deterministically calculate the 3rd.
 */
export function resolveFuelAmounts(input: {
  gallons?: number;
  pricePerGallonCop?: number;
  totalCostCop?: number;
}): { gallons: number; pricePerGallonCop: number; totalCostCop: number } {
  const g =
    typeof input.gallons === "number" && input.gallons > 0
      ? input.gallons
      : null;
  const p =
    typeof input.pricePerGallonCop === "number" && input.pricePerGallonCop > 0
      ? input.pricePerGallonCop
      : null;
  const t =
    typeof input.totalCostCop === "number" && input.totalCostCop > 0
      ? input.totalCostCop
      : null;

  if (g !== null && p !== null && t !== null) {
    return {
      gallons: round2(g),
      pricePerGallonCop: Math.round(p),
      totalCostCop: Math.round(t),
    };
  }
  if (g !== null && p !== null) {
    return {
      gallons: round2(g),
      pricePerGallonCop: Math.round(p),
      totalCostCop: Math.round(g * p),
    };
  }
  if (t !== null && p !== null) {
    return {
      gallons: round2(t / p),
      pricePerGallonCop: Math.round(p),
      totalCostCop: Math.round(t),
    };
  }
  if (t !== null && g !== null) {
    return {
      gallons: round2(g),
      pricePerGallonCop: Math.round(t / g),
      totalCostCop: Math.round(t),
    };
  }
  throw new BadRequestException(
    "Debes ingresar al menos dos valores entre galones, precio por galón y valor total.",
  );
}

function estimateDefaultTankGallons(displacementCc = 200): number {
  if (displacementCc <= 160) return 3.0;
  if (displacementCc <= 300) return 3.5;
  if (displacementCc <= 650) return 4.2;
  return 5.0;
}

export function computeFuelAndTcoAnalytics(
  fuelLogs: FuelLogLike[],
  maintenanceLogs: MaintenanceLogLike[],
  moto: {
    displacementCc?: number | null;
    tankCapacityGallons?: number | null;
    currentOdometerKm?: number | null;
    odometerLastUpdatedAt?: NullableDateValue;
    finesLastCheckedAt?: NullableDateValue;
  },
  now = new Date(),
): FuelAnalyticsSummary {
  const sortedAsc = fuelLogs.toSorted((a, b) => {
    if (a.odometerKm !== b.odometerKm) return a.odometerKm - b.odometerKm;
    return new Date(a.date).getTime() - new Date(b.date).getTime();
  });

  const segments = extractFullToFullSegments(sortedAsc);
  const totalGallons = round2(
    sortedAsc.reduce((acc, l) => acc + Math.max(0, l.gallons), 0),
  );
  const totalFuelSpentCop = Math.round(
    sortedAsc.reduce((acc, l) => acc + Math.max(0, l.totalCostCop), 0),
  );
  const totalMaintSpentCop = Math.round(
    maintenanceLogs.reduce((acc, m) => acc + Math.max(0, m.cost ?? 0), 0),
  );

  const segKm = segments.reduce((acc, s) => acc + s.deltaKm, 0);
  const segGal = segments.reduce((acc, s) => acc + s.gallons, 0);
  const segCost = segments.reduce((acc, s) => acc + s.totalCostCop, 0);

  const avgKmPerGal = segGal > 0 ? round1(segKm / segGal) : null;
  const litersPer100Km =
    avgKmPerGal && avgKmPerGal > 0
      ? round2((LITERS_PER_GALLON * 100) / avgKmPerGal)
      : null;

  const avgPricePerGallonCop =
    sortedAsc.length > 0
      ? Math.round(
          sortedAsc.reduce((acc, l) => acc + l.pricePerGallonCop, 0) /
            sortedAsc.length,
        )
      : null;
  const lastLog = sortedAsc.at(-1);
  const lastPricePerGallonCop = lastLog
    ? Math.round(lastLog.pricePerGallonCop)
    : null;

  const fuelCostPerKmCop = segKm > 0 ? Math.round(segCost / segKm) : null;
  const kmBase = Math.max(segKm, moto.currentOdometerKm ?? 0);
  const realTotalCostPerKmCop =
    kmBase > 0 && totalFuelSpentCop + totalMaintSpentCop > 0
      ? Math.round((totalFuelSpentCop + totalMaintSpentCop) / kmBase)
      : null;

  const tankGal =
    moto.tankCapacityGallons && moto.tankCapacityGallons > 0
      ? moto.tankCapacityGallons
      : estimateDefaultTankGallons(moto.displacementCc ?? undefined);
  const estimatedTankRangeKm = avgKmPerGal
    ? Math.round(avgKmPerGal * tankGal)
    : null;

  const monthlyCosts6m = buildMonthlyCostBuckets(
    sortedAsc,
    maintenanceLogs,
    now,
  );
  const currentBucket = monthlyCosts6m.at(-1);

  const priceTrend: FuelPricePoint[] = sortedAsc.slice(-12).map((l) => ({
    date: new Date(l.date).toISOString().slice(0, 10),
    pricePerGallonCop: Math.round(l.pricePerGallonCop),
    fuelType: l.fuelType ?? FuelType.CORRIENTE,
    stationBrand: l.stationBrand?.trim() || "Otra",
  }));

  return {
    totalFills: sortedAsc.length,
    totalGallons,
    totalFuelSpentCop,
    avgKmPerGal,
    litersPer100Km,
    lastPricePerGallonCop,
    avgPricePerGallonCop,
    fuelCostPerKmCop,
    realTotalCostPerKmCop,
    estimatedTankRangeKm,
    currentMonthFuelCop: currentBucket?.fuelCop ?? 0,
    currentMonthMaintenanceCop: currentBucket?.maintenanceCop ?? 0,
    currentMonthTotalCop: currentBucket?.totalCop ?? 0,
    monthlyCosts6m,
    byFuelType: buildBreakdown(sortedAsc, segments, "fuelType", FUEL_LABELS),
    byRidingCondition: buildBreakdown(
      sortedAsc,
      segments,
      "ridingCondition",
      CONDITION_LABELS,
    ),
    byLoadType: buildBreakdown(sortedAsc, segments, "loadType", LOAD_LABELS),
    stationRanking: buildStationRanking(sortedAsc, segments),
    priceTrend,
    streak: computeWeeklyStreak(
      sortedAsc,
      moto.odometerLastUpdatedAt,
      moto.finesLastCheckedAt,
      now,
    ),
  };
}
