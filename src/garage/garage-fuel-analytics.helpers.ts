import {
  FuelType,
  RiderLoadType,
  RidingCondition,
} from "./schemas/fuel-log.schema";
import type {
  BreakdownEfficiencyRow,
  FuelLogLike,
  MaintenanceLogLike,
  MonthlyCostBucket,
  OptionalDateValue,
  StationRankingRow,
  WeeklyStreakSummary,
} from "./garage-fuel.types";

const MONTH_NAMES_ES = [
  "ene",
  "feb",
  "mar",
  "abr",
  "may",
  "jun",
  "jul",
  "ago",
  "sep",
  "oct",
  "nov",
  "dic",
];

export function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

export interface FullToFullSegment {
  deltaKm: number;
  gallons: number;
  kmPerGal: number;
  totalCostCop: number;
  fuelType: string;
  ridingCondition: string;
  loadType: string;
  stationBrand: string;
}

export function extractFullToFullSegments(
  sortedAsc: FuelLogLike[],
): FullToFullSegment[] {
  const segments: FullToFullSegment[] = [];
  let anchorOdo: number | null = null;
  let pendingGallons = 0;
  let pendingCost = 0;

  for (const log of sortedAsc) {
    if (anchorOdo === null) {
      if (log.isFullTank) {
        anchorOdo = log.odometerKm;
      }
      continue;
    }

    pendingGallons += Math.max(0, log.gallons);
    pendingCost += Math.max(0, log.totalCostCop);

    if (!log.isFullTank) {
      continue;
    }

    const deltaKm = log.odometerKm - anchorOdo;
    if (deltaKm > 5 && pendingGallons > 0.05) {
      const kmPerGal = deltaKm / pendingGallons;
      // Guard against impossible odometer typos (> 400 km/gal for ICE bikes)
      if (kmPerGal >= 10 && kmPerGal <= 400) {
        segments.push({
          deltaKm,
          gallons: pendingGallons,
          kmPerGal,
          totalCostCop: pendingCost,
          fuelType: log.fuelType ?? FuelType.CORRIENTE,
          ridingCondition: log.ridingCondition ?? RidingCondition.MIXED,
          loadType: log.loadType ?? RiderLoadType.SOLO,
          stationBrand: log.stationBrand?.trim() || "Otra",
        });
      }
    }

    anchorOdo = log.odometerKm;
    pendingGallons = 0;
    pendingCost = 0;
  }

  return segments;
}

export function buildBreakdown(
  logs: FuelLogLike[],
  segments: FullToFullSegment[],
  field: "fuelType" | "ridingCondition" | "loadType",
  labels: Record<string, string>,
): BreakdownEfficiencyRow[] {
  const keys = new Set<string>();
  for (const l of logs) {
    keys.add(l[field] || "other");
  }

  const rows: BreakdownEfficiencyRow[] = [];
  for (const key of keys) {
    const matchedLogs = logs.filter((l) => (l[field] || "other") === key);
    const matchedSegs = segments.filter((s) => s[field] === key);
    const totalSpent = matchedLogs.reduce((acc, l) => acc + l.totalCostCop, 0);
    const avgPrice =
      matchedLogs.length > 0
        ? Math.round(
            matchedLogs.reduce((acc, l) => acc + l.pricePerGallonCop, 0) /
              matchedLogs.length,
          )
        : 0;
    const segKm = matchedSegs.reduce((acc, s) => acc + s.deltaKm, 0);
    const segGal = matchedSegs.reduce((acc, s) => acc + s.gallons, 0);
    const avgKmPerGal = segGal > 0 ? round1(segKm / segGal) : null;

    rows.push({
      key,
      label: labels[key] ?? key,
      avgKmPerGal,
      avgPricePerGallonCop: avgPrice,
      totalSpentCop: Math.round(totalSpent),
      fillsCount: matchedLogs.length,
    });
  }

  return rows.sort((a, b) => b.fillsCount - a.fillsCount);
}

export function buildStationRanking(
  logs: FuelLogLike[],
  segments: FullToFullSegment[],
): StationRankingRow[] {
  const brands = new Set<string>();
  for (const l of logs) {
    brands.add(l.stationBrand?.trim() || "Otra");
  }

  const rows: StationRankingRow[] = [];
  for (const brand of brands) {
    const matchedLogs = logs.filter(
      (l) => (l.stationBrand?.trim() || "Otra") === brand,
    );
    const matchedSegs = segments.filter((s) => s.stationBrand === brand);
    const avgPrice = Math.round(
      matchedLogs.reduce((acc, l) => acc + l.pricePerGallonCop, 0) /
        Math.max(1, matchedLogs.length),
    );
    const segKm = matchedSegs.reduce((acc, s) => acc + s.deltaKm, 0);
    const segGal = matchedSegs.reduce((acc, s) => acc + s.gallons, 0);

    rows.push({
      brand,
      avgKmPerGal: segGal > 0 ? round1(segKm / segGal) : null,
      avgPricePerGallonCop: avgPrice,
      fillsCount: matchedLogs.length,
    });
  }

  return rows
    .toSorted((a, b) => (b.avgKmPerGal ?? -1) - (a.avgKmPerGal ?? -1))
    .slice(0, 6);
}

export function buildMonthlyCostBuckets(
  fuelLogs: FuelLogLike[],
  maintenanceLogs: MaintenanceLogLike[],
  now: Date,
): MonthlyCostBucket[] {
  const buckets: MonthlyCostBucket[] = [];
  const map = new Map<string, MonthlyCostBucket>();

  for (let offset = 5; offset >= 0; offset--) {
    const d = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - offset, 1),
    );
    const key = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
    const bucket: MonthlyCostBucket = {
      month: key,
      label: MONTH_NAMES_ES[d.getUTCMonth()] ?? key,
      fuelCop: 0,
      maintenanceCop: 0,
      totalCop: 0,
    };
    buckets.push(bucket);
    map.set(key, bucket);
  }

  for (const f of fuelLogs) {
    const d = new Date(f.date);
    if (Number.isNaN(d.getTime())) continue;
    const key = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
    const b = map.get(key);
    if (b) {
      b.fuelCop += Math.round(f.totalCostCop);
      b.totalCop += Math.round(f.totalCostCop);
    }
  }

  for (const m of maintenanceLogs) {
    if (!m.date) continue;
    const d = new Date(m.date);
    if (Number.isNaN(d.getTime())) continue;
    const key = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
    const b = map.get(key);
    if (b) {
      const cost = Math.round(m.cost ?? 0);
      b.maintenanceCop += cost;
      b.totalCop += cost;
    }
  }

  return buckets;
}

function getIsoWeekKey(date: Date): number {
  const utc = Date.UTC(
    date.getUTCFullYear(),
    date.getUTCMonth(),
    date.getUTCDate(),
  );
  // Monday-based week index since epoch (1970-01-05 was Monday = day 4)
  return Math.floor((utc / 86_400_000 + 3) / 7);
}

function collectActiveWeeks(fuelLogs: FuelLogLike[]): Set<number> {
  const activeWeeks = new Set<number>();
  for (const log of fuelLogs) {
    const d = new Date(log.date);
    if (!Number.isNaN(d.getTime())) {
      activeWeeks.add(getIsoWeekKey(d));
    }
  }
  return activeWeeks;
}

function countConsecutiveStreak(
  activeWeeks: Set<number>,
  currentWeek: number,
): number {
  let currentStreak = 0;
  let misses = 0;
  for (let w = currentWeek; w >= currentWeek - 52; w--) {
    if (activeWeeks.has(w)) {
      currentStreak += 1;
      misses = 0;
    } else {
      misses += 1;
      if (misses >= 2) break;
    }
  }
  return currentStreak;
}

function isWithinWindow(
  value: OptionalDateValue,
  minTimestampMs: number,
): boolean {
  if (!value) return false;
  return new Date(value).getTime() >= minTimestampMs;
}

export function computeWeeklyStreak(
  fuelLogs: FuelLogLike[],
  odometerLastUpdatedAt: OptionalDateValue,
  finesLastCheckedAt: OptionalDateValue,
  now: Date,
): WeeklyStreakSummary {
  const currentWeek = getIsoWeekKey(now);
  const activeWeeks = collectActiveWeeks(fuelLogs);
  const last8Weeks = Array.from({ length: 8 }, (_, idx) =>
    activeWeeks.has(currentWeek - (7 - idx)),
  );
  const currentStreak = countConsecutiveStreak(activeWeeks, currentWeek);

  const loggedFuelThisWeek = activeWeeks.has(currentWeek);
  const thirtyDaysAgoMs = now.getTime() - 30 * 86_400_000;
  const updatedOdometerThisMonth = isWithinWindow(
    odometerLastUpdatedAt,
    thirtyDaysAgoMs,
  );
  const checkedSimitThisMonth = isWithinWindow(
    finesLastCheckedAt,
    thirtyDaysAgoMs,
  );

  const weeklyTasksDone =
    Number(loggedFuelThisWeek) +
    Number(updatedOdometerThisMonth) +
    Number(checkedSimitThisMonth);

  return {
    currentStreakWeeks: currentStreak,
    bestStreakWeeks: activeWeeks.size > 0 ? currentStreak : 0,
    last8Weeks,
    loggedFuelThisWeek,
    updatedOdometerThisMonth,
    checkedSimitThisMonth,
    weeklyTasksDone,
    weeklyTasksTotal: 3,
  };
}
