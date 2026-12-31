import type { RiderTrip } from "./schemas/rider-trip.schema";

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

export type GamificationTripInput = Pick<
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

export interface AggregatedMotoStats {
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

const BADGE_TIER_XP: Record<BadgeTier, number> = {
  LOCKED: 0,
  BRONZE: 50,
  SILVER: 150,
  GOLD: 400,
};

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

export function buildRiderBadges(params: {
  stats: AggregatedMotoStats;
  motoRidesCount: number;
  longestStreakWeeks: number;
  totalTripsCount: number;
  savedPlacesCount: number;
  convoyGroupsJoinedCount: number;
  convoyGroupsLedCount: number;
}): TieredBadgeProgress[] {
  const { stats } = params;
  return [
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
      currentValue: params.motoRidesCount,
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
      currentValue: params.longestStreakWeeks,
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
      currentValue: params.totalTripsCount,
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
      currentValue: params.convoyGroupsJoinedCount,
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
      currentValue: params.convoyGroupsLedCount,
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
      currentValue: params.savedPlacesCount,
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
}

export function summarizeBadgeRewards(badges: TieredBadgeProgress[]): {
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
