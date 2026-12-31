export type NullableDateValue = Date | string | null;
export type OptionalDateValue = NullableDateValue | undefined;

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
