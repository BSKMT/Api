import { BadRequestException } from "@nestjs/common";
import {
  FuelType,
  RiderLoadType,
  RidingCondition,
} from "./schemas/fuel-log.schema";

type NullableDateValue = Date | string | null;
type OptionalDateValue = NullableDateValue | undefined;

export interface FuelLogLike {
  _id?: unknown;
  date: Date | string;
  odometerKm: number;
  tripKm?: number | null;
  fuelType?: string;
  gallons: number;
  pricePerGallonCop: number;
  totalCostCop: number;
  isFullTank: boolean;
  stationBrand?: string;
  stationName?: string | null;
  municipality?: string | null;
  department?: string | null;
  ridingCondition?: string;
  loadType?: string;
  usedAdditive?: boolean;
}

export interface MaintenanceLogLike {
  date?: Date | string;
  cost?: number;
  maintenanceType?: string;
  partsChanged?: string[];
  odometerKm?: number;
}

export interface MonthlyCostBucket {
  month: string; // YYYY-MM
  label: string; // e.g. "dic"
  fuelCop: number;
  maintenanceCop: number;
  totalCop: number;
}

export interface BreakdownEfficiencyRow {
  key: string;
  label: string;
  avgKmPerGal: number | null;
  avgPricePerGallonCop: number;
  totalSpentCop: number;
  fillsCount: number;
}

export interface StationRankingRow {
  brand: string;
  avgKmPerGal: number | null;
  avgPricePerGallonCop: number;
  fillsCount: number;
}

export interface FuelPricePoint {
  date: string;
  pricePerGallonCop: number;
  fuelType: string;
  stationBrand: string;
}

export interface WeeklyStreakSummary {
  currentStreakWeeks: number;
  bestStreakWeeks: number;
  last8Weeks: boolean[];
  loggedFuelThisWeek: boolean;
  updatedOdometerThisMonth: boolean;
  checkedSimitThisMonth: boolean;
  weeklyTasksDone: number;
  weeklyTasksTotal: number;
}

export interface FuelAnalyticsSummary {
  totalFills: number;
  totalGallons: number;
  totalFuelSpentCop: number;
  avgKmPerGal: number | null;
  litersPer100Km: number | null;
  lastPricePerGallonCop: number | null;
  avgPricePerGallonCop: number | null;
  fuelCostPerKmCop: number | null;
  realTotalCostPerKmCop: number | null;
  estimatedTankRangeKm: number | null;
  currentMonthFuelCop: number;
  currentMonthMaintenanceCop: number;
  currentMonthTotalCop: number;
  monthlyCosts6m: MonthlyCostBucket[];
  byFuelType: BreakdownEfficiencyRow[];
  byRidingCondition: BreakdownEfficiencyRow[];
  byLoadType: BreakdownEfficiencyRow[];
  stationRanking: StationRankingRow[];
  priceTrend: FuelPricePoint[];
  streak: WeeklyStreakSummary;
}

export interface BikeHealthPillar {
  id: "soat" | "rtm" | "license" | "simit" | "oil" | "odometer";
  title: string;
  status: "ok" | "warning" | "pending";
  subtitle: string;
  actionLabel: string;
  actionKey: string;
}

export interface BikeHealthSummary {
  score: number;
  total: number;
  statusLabel: string;
  pillars: BikeHealthPillar[];
  nextStep: {
    pillarId: string;
    title: string;
    description: string;
    actionLabel: string;
    actionKey: string;
  } | null;
}

const LITERS_PER_GALLON = 3.78541;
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

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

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

interface FullToFullSegment {
  deltaKm: number;
  gallons: number;
  kmPerGal: number;
  totalCostCop: number;
  fuelType: string;
  ridingCondition: string;
  loadType: string;
  stationBrand: string;
}

function extractFullToFullSegments(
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

function buildBreakdown(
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

function buildStationRanking(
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

function buildMonthlyCostBuckets(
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

function computeWeeklyStreak(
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

function evaluateDatePillar(
  id: "soat" | "rtm" | "license",
  title: string,
  expiry: OptionalDateValue,
  actionKey: string,
  nowMs: number,
): BikeHealthPillar {
  if (!expiry) {
    return {
      id,
      title,
      status: "pending",
      subtitle: "Sin registrar — sincroniza con RUNT o edita manualmente",
      actionLabel: "Configurar",
      actionKey,
    };
  }
  const ms = new Date(expiry).getTime();
  if (Number.isNaN(ms)) {
    return {
      id,
      title,
      status: "pending",
      subtitle: "Fecha por confirmar",
      actionLabel: "Revisar",
      actionKey,
    };
  }
  const days = Math.ceil((ms - nowMs) / 86_400_000);
  const dateIso = new Date(ms).toISOString().slice(0, 10);
  if (days < 0) {
    return {
      id,
      title,
      status: "pending",
      subtitle: `Vencido el ${dateIso} (hace ${Math.abs(days)} días)`,
      actionLabel: "Actualizar",
      actionKey,
    };
  }
  if (days <= 30) {
    return {
      id,
      title,
      status: "warning",
      subtitle: `Vence en ${days} días (${dateIso})`,
      actionLabel: "Renovar",
      actionKey,
    };
  }
  return {
    id,
    title,
    status: "ok",
    subtitle: `Vigente · quedan ${days} días (${dateIso})`,
    actionLabel: "Ver",
    actionKey,
  };
}

export function computeSixPillarBikeHealth(params: {
  soatExpiryDate?: NullableDateValue;
  rtmExpiryDate?: NullableDateValue;
  licenseExpiryDate?: NullableDateValue;
  finesCount?: number | null;
  finesStatus?: string | null;
  finesLastCheckedAt?: NullableDateValue;
  currentOdometerKm?: number | null;
  oilLifePercent?: number;
  hasOilLog: boolean;
  nowMs?: number;
}): BikeHealthSummary {
  const nowMs = params.nowMs ?? Date.now();
  const pillars: BikeHealthPillar[] = [
    evaluateDatePillar(
      "soat",
      "SOAT Obligatorio",
      params.soatExpiryDate,
      "open_legal",
      nowMs,
    ),
    evaluateDatePillar(
      "rtm",
      "Revisión Técnico-Mecánica",
      params.rtmExpiryDate,
      "open_legal",
      nowMs,
    ),
    evaluateDatePillar(
      "license",
      "Licencia de Conducción",
      params.licenseExpiryDate,
      "open_legal",
      nowMs,
    ),
  ];

  // Pillar 4: SIMIT Fines
  const hasSimitCheck =
    Boolean(params.finesLastCheckedAt) && params.finesStatus !== "DESCONOCIDO";
  const finesCount = params.finesCount ?? 0;
  if (!hasSimitCheck) {
    pillars.push({
      id: "simit",
      title: "Multas SIMIT",
      status: "pending",
      subtitle: "Sin consulta registrada aún",
      actionLabel: "Ver SIMIT",
      actionKey: "open_legal",
    });
  } else if (finesCount > 0) {
    pillars.push({
      id: "simit",
      title: "Multas SIMIT",
      status: "warning",
      subtitle: `${finesCount} comparendo(s) pendiente(s) en última consulta`,
      actionLabel: "Revisar multas",
      actionKey: "open_legal",
    });
  } else {
    pillars.push({
      id: "simit",
      title: "Multas SIMIT",
      status: "ok",
      subtitle: "Sin multas en última consulta oficial",
      actionLabel: "Ver",
      actionKey: "open_legal",
    });
  }

  // Pillar 5: Oil / Maintenance
  if (!params.hasOilLog) {
    pillars.push({
      id: "oil",
      title: "Aceite y Mantenimiento",
      status: "pending",
      subtitle: "Registra tu último cambio de aceite para calcular el próximo",
      actionLabel: "Registrar cambio de aceite",
      actionKey: "add_maintenance",
    });
  } else if ((params.oilLifePercent ?? 100) <= 20) {
    pillars.push({
      id: "oil",
      title: "Aceite y Mantenimiento",
      status: "warning",
      subtitle: `Vida útil baja (${params.oilLifePercent ?? 0}%) — agenda tu taller`,
      actionLabel: "Registrar mantenimiento",
      actionKey: "add_maintenance",
    });
  } else {
    pillars.push({
      id: "oil",
      title: "Aceite y Mantenimiento",
      status: "ok",
      subtitle: `Aceite al ${params.oilLifePercent ?? 100}% de vida útil`,
      actionLabel: "Ver bitácora",
      actionKey: "add_maintenance",
    });
  }

  // Pillar 6: Odometer
  const odo = params.currentOdometerKm ?? 0;
  if (odo <= 0) {
    pillars.push({
      id: "odometer",
      title: "Kilometraje",
      status: "pending",
      subtitle: "Registra tu odómetro para calcular rendimiento y desgastes",
      actionLabel: "Registrar kilometraje",
      actionKey: "update_odometer",
    });
  } else {
    pillars.push({
      id: "odometer",
      title: "Kilometraje",
      status: "ok",
      subtitle: `${odo.toLocaleString("es-CO")} km registrados`,
      actionLabel: "Actualizar",
      actionKey: "update_odometer",
    });
  }

  const okCount = pillars.filter((p) => p.status === "ok").length;
  const firstPriority =
    pillars.find((p) => p.status === "pending") ??
    pillars.find((p) => p.status === "warning") ??
    null;

  let statusLabel = "al día";
  if (okCount <= 2) {
    statusLabel = "requiere atención";
  } else if (okCount < pillars.length) {
    statusLabel = "en progreso";
  }

  return {
    score: okCount,
    total: pillars.length,
    statusLabel,
    pillars,
    nextStep: firstPriority
      ? {
          pillarId: firstPriority.id,
          title: firstPriority.title,
          description: firstPriority.subtitle,
          actionLabel: firstPriority.actionLabel,
          actionKey: firstPriority.actionKey,
        }
      : null,
  };
}
