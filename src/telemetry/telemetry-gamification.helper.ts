import { TripTransportMode } from "./schemas/rider-trip.schema";
import {
  buildRiderBadges,
  summarizeBadgeRewards,
  type AggregatedMotoStats,
  type GamificationTripInput,
  type TieredBadgeProgress,
} from "./telemetry-badges.helper";

export type { BadgeCategory, BadgeTier } from "./telemetry-badges.helper";
export type { TieredBadgeProgress };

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

const ONE_WEEK_MS = 7 * 86_400_000;
const COLOMBIA_UTC_OFFSET_MS = 5 * 3_600_000;
const XP_PER_LEVEL = 500;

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

  const badges = buildRiderBadges({
    stats,
    motoRidesCount: motoTrips.length,
    longestStreakWeeks: streaks.longestStreakWeeks,
    totalTripsCount: input.trips.length,
    savedPlacesCount: input.savedPlacesCount,
    convoyGroupsJoinedCount: input.convoyGroupsJoinedCount,
    convoyGroupsLedCount: input.convoyGroupsLedCount,
  });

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
