import { TripTransportMode, type RiderTrip } from "./schemas/rider-trip.schema";

export type BadgeTier = "LOCKED" | "BRONZE" | "SILVER" | "GOLD";
export type BadgeCategory = "RIDING" | "CLUB_TOOLS";

export interface TieredBadgeProgress {
  id: string;
  name: string;
  description: string;
  category: BadgeCategory;
  tier: BadgeTier;
  currentValue: number;
  bronzeTarget: number;
  silverTarget: number;
  goldTarget: number;
  nextTarget: number;
  progressFraction: number;
  unit: string;
}

export interface RiderGamificationSummary {
  xp: number;
  level: number;
  levelProgressFraction: number;
  xpToNextLevel: number;
  rankTitle: string;
  currentStreakWeeks: number;
  longestStreakWeeks: number;
  totalMotoDistanceKm: number;
  totalMotoRides: number;
  unlockedBadgesCount: number;
  badges: TieredBadgeProgress[];
}

type GamificationTripInput = Pick<
  RiderTrip,
  | "transportMode"
  | "distanceMeters"
  | "durationSeconds"
  | "movingDurationSeconds"
  | "maxLeanAngleDeg"
  | "elevationGainMeters"
  | "smoothnessScore"
  | "startTimeMillis"
  | "isAutoDetected"
  | "posterUrl"
>;

interface AggregatedMotoStats {
  totalDistanceKm: number;
  longestSingleRideKm: number;
  totalMovingHours: number;
  totalElevationM: number;
  maxLeanEver: number;
  nightRides: number;
  earlyBirdRides: number;
  smoothEcoRides: number;
  autoDetectedRides: number;
  sharedPosters: number;
}

const ONE_WEEK_MS = 7 * 86_400_000;
const COLOMBIA_UTC_OFFSET_MS = 5 * 3_600_000;
const XP_PER_LEVEL = 500;

const BADGE_TIER_XP: Record<BadgeTier, number> = {
  LOCKED: 0,
  BRONZE: 50,
  SILVER: 150,
  GOLD: 400,
};

const RANK_LADDER: { minLevel: number; title: string }[] = [
  { minLevel: 20, title: "Leyenda BSK" },
  { minLevel: 14, title: "Capitán de Ruta" },
  { minLevel: 10, title: "Maestro de Curvas" },
  { minLevel: 6, title: "Veterano BSK" },
  { minLevel: 3, title: "Rutero Activo" },
  { minLevel: 1, title: "Novato BSK" },
];

export function resolveRankTitle(level: number): string {
  for (const entry of RANK_LADDER) {
    if (level >= entry.minLevel) {
      return entry.title;
    }
  }
  return "Novato BSK";
}

function getUtcMondayMillis(timestampMs: number): number {
  const d = new Date(timestampMs);
  const utc = new Date(
    Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()),
  );
  const day = utc.getUTCDay() || 7;
  utc.setUTCDate(utc.getUTCDate() - (day - 1));
  return utc.getTime();
}

function computeLongestConsecutiveWeeks(sortedMondays: number[]): number {
  let longest = 1;
  let running = 1;
  for (let i = 1; i < sortedMondays.length; i++) {
    if (sortedMondays[i] - sortedMondays[i - 1] === ONE_WEEK_MS) {
      running++;
      longest = Math.max(longest, running);
    } else {
      running = 1;
    }
  }
  return longest;
}

function computeCurrentActiveStreak(
  sortedMondays: number[],
  nowMs: number,
): number {
  const currentMonday = getUtcMondayMillis(nowMs);
  const lastMonday = sortedMondays.at(-1);
  if (
    lastMonday !== currentMonday &&
    lastMonday !== currentMonday - ONE_WEEK_MS
  ) {
    return 0;
  }

  let current = 1;
  for (let i = sortedMondays.length - 1; i > 0; i--) {
    if (sortedMondays[i] - sortedMondays[i - 1] !== ONE_WEEK_MS) {
      break;
    }
    current++;
  }
  return current;
}

export function computeWeeklyStreaks(
  timestampsMs: number[],
  nowMs = Date.now(),
): { currentStreakWeeks: number; longestStreakWeeks: number } {
  if (timestampsMs.length === 0) {
    return { currentStreakWeeks: 0, longestStreakWeeks: 0 };
  }

  const weekMillisSet = new Set<number>();
  for (const ts of timestampsMs) {
    weekMillisSet.add(getUtcMondayMillis(ts));
  }

  const sortedMondays = Array.from(weekMillisSet).sort((a, b) => a - b);
  return {
    currentStreakWeeks: computeCurrentActiveStreak(sortedMondays, nowMs),
    longestStreakWeeks: computeLongestConsecutiveWeeks(sortedMondays),
  };
}

function buildTieredBadge(params: {
  id: string;
  name: string;
  description: string;
  category: BadgeCategory;
  currentValue: number;
  bronze: number;
  silver: number;
  gold: number;
  unit: string;
}): TieredBadgeProgress {
  const val = Math.max(0, params.currentValue);
  let tier: BadgeTier = "LOCKED";
  let nextTarget = params.bronze;
  let base = 0;

  if (val >= params.gold) {
    tier = "GOLD";
    nextTarget = params.gold;
  } else if (val >= params.silver) {
    tier = "SILVER";
    nextTarget = params.gold;
    base = params.silver;
  } else if (val >= params.bronze) {
    tier = "BRONZE";
    nextTarget = params.silver;
    base = params.bronze;
  }

  const progressFraction =
    tier === "GOLD"
      ? 1
      : Math.min(1, Math.max(0, (val - base) / Math.max(1, nextTarget - base)));

  return {
    id: params.id,
    name: params.name,
    description: params.description,
    category: params.category,
    tier,
    currentValue: Math.round(val * 10) / 10,
    bronzeTarget: params.bronze,
    silverTarget: params.silver,
    goldTarget: params.gold,
    nextTarget,
    progressFraction: Math.round(progressFraction * 1000) / 1000,
    unit: params.unit,
  };
}

function aggregateMotoTripStats(
  motoTrips: GamificationTripInput[],
): AggregatedMotoStats {
  const stats: AggregatedMotoStats = {
    totalDistanceKm: 0,
    longestSingleRideKm: 0,
    totalMovingHours: 0,
    totalElevationM: 0,
    maxLeanEver: 0,
    nightRides: 0,
    earlyBirdRides: 0,
    smoothEcoRides: 0,
    autoDetectedRides: 0,
    sharedPosters: 0,
  };

  for (const t of motoTrips) {
    const distKm = (t.distanceMeters || 0) / 1000;
    const movingSec = t.movingDurationSeconds || t.durationSeconds || 0;
    stats.totalDistanceKm += distKm;
    stats.longestSingleRideKm = Math.max(stats.longestSingleRideKm, distKm);
    stats.totalMovingHours += movingSec / 3600;
    stats.totalElevationM += t.elevationGainMeters || 0;
    stats.maxLeanEver = Math.max(stats.maxLeanEver, t.maxLeanAngleDeg || 0);

    const colombiaHour = new Date(
      t.startTimeMillis - COLOMBIA_UTC_OFFSET_MS,
    ).getUTCHours();
    if (colombiaHour >= 20 || colombiaHour < 5) stats.nightRides++;
    if (colombiaHour >= 5 && colombiaHour < 7) stats.earlyBirdRides++;
    if ((t.smoothnessScore ?? 0) >= 88 && (t.distanceMeters ?? 0) >= 5000) {
      stats.smoothEcoRides++;
    }
    if (t.isAutoDetected) stats.autoDetectedRides++;
    if (t.posterUrl) stats.sharedPosters++;
  }

  return stats;
}

function summarizeBadgeRewards(badges: TieredBadgeProgress[]): {
  badgeXp: number;
  unlockedBadgesCount: number;
} {
  let badgeXp = 0;
  let unlockedBadgesCount = 0;
  for (const b of badges) {
    if (b.tier !== "LOCKED") {
      unlockedBadgesCount++;
    }
    badgeXp += BADGE_TIER_XP[b.tier];
  }
  return { badgeXp, unlockedBadgesCount };
}

export function computeRiderGamification(input: {
  trips: GamificationTripInput[];
  savedPlacesCount: number;
  convoyGroupsJoinedCount: number;
  convoyGroupsLedCount: number;
  nowMs?: number;
}): RiderGamificationSummary {
  const motoTrips = input.trips.filter(
    (t) => !t.transportMode || t.transportMode === TripTransportMode.MOTORCYCLE,
  );
  const stats = aggregateMotoTripStats(motoTrips);
  const streaks = computeWeeklyStreaks(
    motoTrips.map((t) => t.startTimeMillis),
    input.nowMs,
  );

  const badges: TieredBadgeProgress[] = [
    // ── Riding Category (10 badges) ──
    buildTieredBadge({
      id: "mileage",
      name: "Kilometraje",
      description: "Distancia acumulada en motocicleta",
      category: "RIDING",
      currentValue: stats.totalDistanceKm,
      bronze: 100,
      silver: 1000,
      gold: 5000,
      unit: "km",
    }),
    buildTieredBadge({
      id: "regular_rider",
      name: "Habitual",
      description: "Total de rodadas registradas en moto",
      category: "RIDING",
      currentValue: motoTrips.length,
      bronze: 10,
      silver: 50,
      gold: 150,
      unit: "viajes",
    }),
    buildTieredBadge({
      id: "long_distance",
      name: "Larga distancia",
      description: "Rodada más larga en un solo trayecto",
      category: "RIDING",
      currentValue: stats.longestSingleRideKm,
      bronze: 50,
      silver: 200,
      gold: 500,
      unit: "km",
    }),
    buildTieredBadge({
      id: "endurance",
      name: "Resistencia",
      description: "Tiempo acumulado en movimiento",
      category: "RIDING",
      currentValue: stats.totalMovingHours,
      bronze: 1,
      silver: 25,
      gold: 100,
      unit: "h",
    }),
    buildTieredBadge({
      id: "streak",
      name: "Racha semanal",
      description: "Semanas consecutivas saliendo a rodar",
      category: "RIDING",
      currentValue: streaks.longestStreakWeeks,
      bronze: 2,
      silver: 6,
      gold: 16,
      unit: "sem",
    }),
    buildTieredBadge({
      id: "climber",
      name: "Escalador andino",
      description: "Desnivel positivo acumulado en montaña",
      category: "RIDING",
      currentValue: stats.totalElevationM,
      bronze: 1000,
      silver: 10_000,
      gold: 40_000,
      unit: "m",
    }),
    buildTieredBadge({
      id: "apex_hunter",
      name: "Cazador de curvas",
      description: "Máximo ángulo de inclinación registrado",
      category: "RIDING",
      currentValue: stats.maxLeanEver,
      bronze: 25,
      silver: 35,
      gold: 45,
      unit: "°",
    }),
    buildTieredBadge({
      id: "night_rider",
      name: "Motero nocturno",
      description: "Rodadas iniciadas entre 8:00 p. m. y 5:00 a. m.",
      category: "RIDING",
      currentValue: stats.nightRides,
      bronze: 5,
      silver: 20,
      gold: 50,
      unit: "viajes",
    }),
    buildTieredBadge({
      id: "early_bird",
      name: "Madrugador",
      description: "Salidas antes de las 7:00 a. m.",
      category: "RIDING",
      currentValue: stats.earlyBirdRides,
      bronze: 5,
      silver: 20,
      gold: 50,
      unit: "viajes",
    }),
    buildTieredBadge({
      id: "smooth_eco",
      name: "Piloto fluido",
      description: "Viajes con suavidad ≥ 88/100 y distancia ≥ 5 km",
      category: "RIDING",
      currentValue: stats.smoothEcoRides,
      bronze: 5,
      silver: 25,
      gold: 75,
      unit: "viajes",
    }),

    // ── Club & Ecosystem Category (6 badges) ──
    buildTieredBadge({
      id: "hands_free",
      name: "Manos libres",
      description: "Recorridos capturados con auto-detección",
      category: "CLUB_TOOLS",
      currentValue: stats.autoDetectedRides,
      bronze: 1,
      silver: 15,
      gold: 50,
      unit: "viajes",
    }),
    buildTieredBadge({
      id: "navigator",
      name: "Navegante BSK",
      description: "Viajes totales sincronizados en la nube BSK",
      category: "CLUB_TOOLS",
      currentValue: input.trips.length,
      bronze: 1,
      silver: 20,
      gold: 100,
      unit: "viajes",
    }),
    buildTieredBadge({
      id: "convoy_rider",
      name: "Piloto en convoy",
      description: "Participación en grupos de rodada en vivo",
      category: "CLUB_TOOLS",
      currentValue: input.convoyGroupsJoinedCount,
      bronze: 1,
      silver: 5,
      gold: 20,
      unit: "grupos",
    }),
    buildTieredBadge({
      id: "convoy_leader",
      name: "Líder de caravana",
      description: "Grupos de convoy creados y liderados",
      category: "CLUB_TOOLS",
      currentValue: input.convoyGroupsLedCount,
      bronze: 1,
      silver: 5,
      gold: 15,
      unit: "grupos",
    }),
    buildTieredBadge({
      id: "place_explorer",
      name: "Explorador de lugares",
      description: "Lugares favoritos y miradores guardados",
      category: "CLUB_TOOLS",
      currentValue: input.savedPlacesCount,
      bronze: 1,
      silver: 10,
      gold: 30,
      unit: "lugares",
    }),
    buildTieredBadge({
      id: "storyteller",
      name: "Narrador de ruta",
      description: "Pósteres de rodada generados y compartidos",
      category: "CLUB_TOOLS",
      currentValue: stats.sharedPosters,
      bronze: 1,
      silver: 10,
      gold: 30,
      unit: "pósteres",
    }),
  ];

  // XP formula: 5 XP per km + 25 XP per ride + badge tier bonuses (50/150/400)
  const { badgeXp, unlockedBadgesCount } = summarizeBadgeRewards(badges);
  const xp = Math.round(
    stats.totalDistanceKm * 5 + motoTrips.length * 25 + badgeXp,
  );
  const level = Math.floor(xp / XP_PER_LEVEL) + 1;
  const xpIntoLevel = xp % XP_PER_LEVEL;

  return {
    xp,
    level,
    levelProgressFraction:
      Math.round((xpIntoLevel / XP_PER_LEVEL) * 1000) / 1000,
    xpToNextLevel: XP_PER_LEVEL - xpIntoLevel,
    rankTitle: resolveRankTitle(level),
    currentStreakWeeks: streaks.currentStreakWeeks,
    longestStreakWeeks: streaks.longestStreakWeeks,
    totalMotoDistanceKm: Math.round(stats.totalDistanceKm * 10) / 10,
    totalMotoRides: motoTrips.length,
    unlockedBadgesCount,
    badges,
  };
}
