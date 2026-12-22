import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { InjectModel } from "@nestjs/mongoose";
import { randomBytes } from "node:crypto";
import type { Model } from "mongoose";
import {
  RiderTrip,
  TripTransportMode,
  type RiderTripDocument,
} from "./schemas/rider-trip.schema";
import {
  RiderSavedPlace,
  SavedPlaceCategory,
  type RiderSavedPlaceDocument,
} from "./schemas/saved-place.schema";
import {
  ConvoyGroup,
  type ConvoyGroupDocument,
  type ConvoyLivePosition,
  type ConvoyMemberEntry,
} from "./schemas/convoy-group.schema";
import type {
  ConvoySosDto,
  CreateConvoyGroupDto,
  JoinConvoyGroupDto,
  SyncTripDto,
  UpdateConvoyPositionDto,
  UpdateTripDto,
  UpsertSavedPlaceDto,
} from "./dto/telemetry.dto";
import {
  computeRiderGamification,
  type RiderGamificationSummary,
} from "./telemetry-gamification.helper";
import {
  decodePolylineToLngLat,
  signConvoyEdgeToken,
} from "./telemetry-token.helper";
import { BirdRealtimeService } from "../bird/bird-realtime.service";
import { KvCacheService } from "../kv/kv-cache.service";
import type { EnvironmentConfig } from "../config/config.interface";

const LIVE_POSITION_TTL_MS = 5 * 60 * 1000; // 5 min freshness window
const CONVOY_INACTIVITY_TTL_MS = 24 * 60 * 60 * 1000; // 24 h inactivity expiration
const MAX_CONVOY_MEMBERS = 120;
const MAX_TRIPS_PER_USER = 2_000;
const MAX_PLACES_PER_USER = 200;
const MAX_ACTIVE_CONVOYS_PER_USER = 20;
const MAX_FAILED_JOIN_ATTEMPTS = 5;
const FAILED_JOIN_WINDOW_SEC = 300;
const MIN_EDGE_SECRET_LENGTH = 32;
const CONVOY_CODE_PATTERN = /^[A-Z0-9-]{4,24}$/;
const CONVOY_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export interface TelemetryActor {
  userId: string;
  betterAuthId: string;
  displayName: string;
}

export interface PublicConvoyMember {
  userId: string;
  displayName: string;
  role: ConvoyMemberEntry["role"];
  motorcycleName: string;
  plate: string | null;
  joinedAt: Date;
  pinned: boolean;
  isAnonymous: boolean;
}

/**
 * SEC-06: Generates a 40-bit entropy convoy join code (`BSK-XXXX-XXXX`).
 */
export function generateHighEntropyConvoyCode(): string {
  const bytes = randomBytes(8);
  let partA = "";
  let partB = "";
  for (let i = 0; i < 4; i++) {
    partA += CONVOY_CODE_ALPHABET[bytes[i] % CONVOY_CODE_ALPHABET.length];
    partB += CONVOY_CODE_ALPHABET[bytes[i + 4] % CONVOY_CODE_ALPHABET.length];
  }
  return `BSK-${partA}-${partB}`;
}

/**
 * SEC-07: Strips internal `betterAuthId` and peer-only PII (`plate`, `pinned`,
 * and anonymous name/bike) before returning convoy members over REST.
 */
export function toPublicConvoyMember(
  member: ConvoyMemberEntry,
  viewerUserId: string,
): PublicConvoyMember {
  const isSelf = member.userId === viewerUserId;
  const hideIdentity = Boolean(member.isAnonymous) && !isSelf;
  return {
    userId: member.userId,
    displayName: hideIdentity ? "Piloto Anónimo" : member.displayName,
    role: member.role,
    motorcycleName: hideIdentity ? "Motocicleta" : member.motorcycleName,
    plate: isSelf ? (member.plate ?? null) : null,
    joinedAt: member.joinedAt,
    pinned: isSelf ? Boolean(member.pinned) : false,
    isAnonymous: Boolean(member.isAnonymous),
  };
}

/**
 * SEC-07: Enforces anonymous mode server-side by redacting identity, bike model,
 * and GPS telemetry whenever `isAnonymous === true`.
 */
export function toPublicConvoyPosition(
  pos: ConvoyLivePosition,
): ConvoyLivePosition {
  if (!pos.isAnonymous) {
    return pos;
  }
  return {
    ...pos,
    displayName: "Piloto Anónimo",
    motorcycleName: "Motocicleta",
    lat: 0,
    lng: 0,
    speedKmh: 0,
    bearing: 0,
    leanAngleDeg: 0,
    isAnonymous: true,
  };
}

@Injectable()
export class TelemetryService {
  private readonly logger = new Logger(TelemetryService.name);

  constructor(
    @InjectModel(RiderTrip.name)
    private readonly tripModel: Model<RiderTripDocument>,
    @InjectModel(RiderSavedPlace.name)
    private readonly placeModel: Model<RiderSavedPlaceDocument>,
    @InjectModel(ConvoyGroup.name)
    private readonly convoyModel: Model<ConvoyGroupDocument>,
    private readonly configService: ConfigService<EnvironmentConfig>,
    @Optional() private readonly birdRealtime?: BirdRealtimeService,
    @Optional() private readonly kvCache?: KvCacheService,
  ) {}

  // ── Trips (MongoDB Atlas Local-First Sync) ──────────────────────────

  async batchSyncTrips(
    userId: string,
    trips: SyncTripDto[],
  ): Promise<{
    syncedCount: number;
    syncedIds: string[];
    gamification: RiderGamificationSummary;
  }> {
    const syncedIds: string[] = [];
    let currentTripCount = await this.tripModel.countDocuments({
      userId,
      deletedAt: null,
    });

    for (const dto of trips) {
      const cleanClientId = dto.clientRideId.trim();
      if (!cleanClientId) continue;

      const existingTrip = await this.tripModel.exists({
        userId,
        clientRideId: cleanClientId,
        deletedAt: null,
      });
      if (!existingTrip && currentTripCount >= MAX_TRIPS_PER_USER) {
        throw new BadRequestException(
          `Has alcanzado el límite de ${MAX_TRIPS_PER_USER} recorridos guardados.`,
        );
      }

      const decodedCoords = dto.encodedPolyline
        ? decodePolylineToLngLat(dto.encodedPolyline, 400)
        : [];
      const fallbackCoords: [number, number][] =
        decodedCoords.length >= 2
          ? decodedCoords
          : (dto.pointsSample ?? [])
              .filter(
                (p) =>
                  Number.isFinite(p.lat) &&
                  Number.isFinite(p.lng) &&
                  p.lat >= -90 &&
                  p.lat <= 90 &&
                  p.lng >= -180 &&
                  p.lng <= 180,
              )
              .slice(0, 400)
              .map((p) => [p.lng, p.lat]);

      const updateDoc: Record<string, unknown> = {
        userId,
        clientRideId: cleanClientId,
        motorcycleId: dto.motorcycleId ?? null,
        motorcycleLabel: dto.motorcycleLabel ?? null,
        transportMode: dto.transportMode ?? TripTransportMode.MOTORCYCLE,
        title: dto.title.trim(),
        originLabel: dto.originLabel?.trim() || null,
        destinationLabel: dto.destinationLabel?.trim() || null,
        startTimeMillis: dto.startTimeMillis,
        endTimeMillis: dto.endTimeMillis,
        distanceMeters: dto.distanceMeters,
        durationSeconds: dto.durationSeconds,
        movingDurationSeconds: dto.movingDurationSeconds ?? dto.durationSeconds,
        maxSpeedKmh: dto.maxSpeedKmh ?? 0,
        avgSpeedKmh: dto.avgSpeedKmh ?? 0,
        maxLeanAngleDeg: dto.maxLeanAngleDeg ?? 0,
        maxLeanLeftDeg: dto.maxLeanLeftDeg ?? 0,
        maxLeanRightDeg: dto.maxLeanRightDeg ?? 0,
        maxGForce: dto.maxGForce ?? 1.0,
        elevationGainMeters: dto.elevationGainMeters ?? 0,
        smoothnessScore: dto.smoothnessScore ?? 85,
        speedBands: dto.speedBands ?? {
          urbanSec: 0,
          cruiseSec: 0,
          highwaySec: 0,
          fastSec: 0,
        },
        encodedPolyline: dto.encodedPolyline ?? "",
        pointsSample: (dto.pointsSample ?? []).slice(0, 1500).map((p) => ({
          ts: p.ts,
          lat: p.lat,
          lng: p.lng,
          alt: p.alt ?? 0,
          spd: p.spd ?? 0,
          lean: p.lean ?? 0,
          pitch: p.pitch ?? 0,
          g: p.g ?? 1.0,
          brg: p.brg ?? 0,
        })),
        isAutoDetected: Boolean(dto.isAutoDetected),
        odometerSynced: Boolean(dto.odometerSynced),
        posterUrl: dto.posterUrl ?? null,
        deletedAt: null,
      };

      if (fallbackCoords.length >= 2) {
        updateDoc.geojsonRoute = {
          type: "LineString",
          coordinates: fallbackCoords,
        };
      }

      await this.tripModel.findOneAndUpdate(
        { userId, clientRideId: cleanClientId },
        { $set: updateDoc },
        { upsert: true, new: true, setDefaultsOnInsert: true },
      );
      if (!existingTrip) {
        currentTripCount += 1;
      }
      syncedIds.push(cleanClientId);
    }

    const gamification = await this.getGamification(userId);
    return {
      syncedCount: syncedIds.length,
      syncedIds,
      gamification,
    };
  }

  async listTrips(
    userId: string,
    opts?: {
      transportMode?: string;
      motorcycleId?: string;
      limit?: number;
      includePoints?: boolean;
    },
  ) {
    const filter: Record<string, unknown> = { userId, deletedAt: null };
    if (
      opts?.transportMode &&
      Object.values(TripTransportMode).includes(
        opts.transportMode as TripTransportMode,
      )
    ) {
      filter.transportMode = opts.transportMode;
    }
    if (opts?.motorcycleId) {
      filter.motorcycleId = opts.motorcycleId;
    }

    const limit = Math.min(Math.max(opts?.limit ?? 150, 1), 250);
    // SEC-09: Exclude heavy arrays (`pointsSample` and `geojsonRoute`) on list queries.
    const projection = opts?.includePoints
      ? undefined
      : { pointsSample: 0, geojsonRoute: 0 };

    return this.tripModel
      .find(filter, projection)
      .sort({ startTimeMillis: -1 })
      .limit(limit)
      .lean<RiderTrip[]>();
  }

  async getTripDetail(userId: string, clientRideId: string) {
    const trip = await this.tripModel
      .findOne({ userId, clientRideId: clientRideId.trim(), deletedAt: null })
      .lean();
    if (!trip) {
      throw new NotFoundException("Recorrido no encontrado");
    }
    return trip;
  }

  async updateTrip(
    userId: string,
    clientRideId: string,
    dto: UpdateTripDto,
  ): Promise<Record<string, unknown>> {
    const patch: Record<string, unknown> = {};
    if (dto.title !== undefined) patch.title = dto.title.trim();
    if (dto.transportMode !== undefined)
      patch.transportMode = dto.transportMode;
    if (dto.motorcycleId !== undefined) patch.motorcycleId = dto.motorcycleId;
    if (dto.motorcycleLabel !== undefined)
      patch.motorcycleLabel = dto.motorcycleLabel;
    if (dto.originLabel !== undefined) patch.originLabel = dto.originLabel;
    if (dto.destinationLabel !== undefined)
      patch.destinationLabel = dto.destinationLabel;

    const updated = await this.tripModel
      .findOneAndUpdate(
        { userId, clientRideId: clientRideId.trim(), deletedAt: null },
        { $set: patch },
        { new: true, projection: { pointsSample: 0, geojsonRoute: 0 } },
      )
      .lean();
    if (!updated) {
      throw new NotFoundException("Recorrido no encontrado");
    }
    return updated;
  }

  async deleteTrip(
    userId: string,
    clientRideId: string,
  ): Promise<{ deleted: true }> {
    const res = await this.tripModel.findOneAndUpdate(
      { userId, clientRideId: clientRideId.trim(), deletedAt: null },
      { $set: { deletedAt: new Date() } },
    );
    if (!res) {
      throw new NotFoundException("Recorrido no encontrado");
    }
    return { deleted: true };
  }

  // ── Saved Places ("Mis Lugares") ────────────────────────────────────

  async listSavedPlaces(userId: string) {
    return this.placeModel
      .find({ userId })
      .sort({ visitCount: -1, lastVisitedAt: -1 })
      .limit(MAX_PLACES_PER_USER)
      .lean();
  }

  async upsertSavedPlace(userId: string, dto: UpsertSavedPlaceDto) {
    const cleanClientId = dto.clientId.trim();
    const existing = await this.placeModel.exists({
      userId,
      clientId: cleanClientId,
    });
    if (!existing) {
      const placeCount = await this.placeModel.countDocuments({ userId });
      if (placeCount >= MAX_PLACES_PER_USER) {
        throw new BadRequestException(
          `Has alcanzado el límite de ${MAX_PLACES_PER_USER} lugares guardados.`,
        );
      }
    }

    return this.placeModel
      .findOneAndUpdate(
        { userId, clientId: cleanClientId },
        {
          $set: {
            userId,
            clientId: cleanClientId,
            name: dto.name.trim(),
            address: dto.address?.trim() ?? "",
            category: dto.category ?? SavedPlaceCategory.FAVORITE,
            lat: dto.lat,
            lng: dto.lng,
            location: {
              type: "Point",
              coordinates: [dto.lng, dto.lat],
            },
            visitCount: dto.visitCount ?? 1,
            lastVisitedAt: new Date(),
            notes: dto.notes?.trim() ?? null,
          },
        },
        { upsert: true, new: true, setDefaultsOnInsert: true },
      )
      .lean();
  }

  async deleteSavedPlace(
    userId: string,
    clientId: string,
  ): Promise<{ deleted: true }> {
    await this.placeModel.deleteOne({ userId, clientId: clientId.trim() });
    return { deleted: true };
  }

  // ── Gamification & Bootstrap ────────────────────────────────────────

  async getGamification(userId: string): Promise<RiderGamificationSummary> {
    const [trips, savedPlacesCount, convoyGroups] = await Promise.all([
      this.tripModel
        .find(
          { userId, deletedAt: null },
          {
            transportMode: 1,
            distanceMeters: 1,
            durationSeconds: 1,
            movingDurationSeconds: 1,
            maxLeanAngleDeg: 1,
            elevationGainMeters: 1,
            smoothnessScore: 1,
            startTimeMillis: 1,
            isAutoDetected: 1,
            posterUrl: 1,
          },
        )
        .sort({ startTimeMillis: -1 })
        .limit(MAX_TRIPS_PER_USER)
        .lean(),
      this.placeModel.countDocuments({ userId }),
      this.convoyModel
        .find({ "members.userId": userId }, { leaderUserId: 1 })
        .sort({ lastActivityAt: -1 })
        .limit(200)
        .lean(),
    ]);

    const convoyGroupsJoinedCount = convoyGroups.length;
    const convoyGroupsLedCount = convoyGroups.filter(
      (g) => g.leaderUserId === userId,
    ).length;

    return computeRiderGamification({
      trips,
      savedPlacesCount,
      convoyGroupsJoinedCount,
      convoyGroupsLedCount,
    });
  }

  async getBootstrap(userId: string) {
    const [rawTrips, places, gamification, convoys] = await Promise.all([
      this.listTrips(userId, { limit: 150, includePoints: false }),
      this.listSavedPlaces(userId),
      this.getGamification(userId),
      this.listConvoyGroups(userId),
    ]);

    const roamPolylines = rawTrips
      .filter((t) => Boolean(t.encodedPolyline))
      .map((t) => ({
        clientRideId: t.clientRideId,
        transportMode: t.transportMode,
        encodedPolyline: t.encodedPolyline,
        avgSpeedKmh: t.avgSpeedKmh,
        maxSpeedKmh: t.maxSpeedKmh,
        startTimeMillis: t.startTimeMillis,
      }));

    // SEC-09: Avoid duplicating large `encodedPolyline` strings in both `trips` and `roamPolylines`.
    const trips = rawTrips.map((t) => ({
      ...t,
      encodedPolyline: "",
    }));

    return {
      trips,
      roamPolylines,
      places,
      gamification,
      convoys,
    };
  }

  // ── Convoy Groups & Real-Time Intercom Signaling ────────────────────

  private normalizeConvoyCode(raw: string): string {
    const clean = raw.trim().toUpperCase();
    if (!CONVOY_CODE_PATTERN.test(clean)) {
      throw new BadRequestException(
        "Código de convoy inválido (ej. BSK-7K9P-M4R2)",
      );
    }
    return clean;
  }

  private filterFreshPositions(
    positions: ConvoyLivePosition[],
    nowMs = Date.now(),
  ): ConvoyLivePosition[] {
    return (positions ?? [])
      .filter(
        (p) => nowMs - new Date(p.updatedAt).getTime() <= LIVE_POSITION_TTL_MS,
      )
      .map(toPublicConvoyPosition);
  }

  private isGroupExpired(
    lastActivityAt: Date | null | undefined,
    nowMs: number,
  ): boolean {
    if (!lastActivityAt) return false;
    return (
      nowMs - new Date(lastActivityAt).getTime() > CONVOY_INACTIVITY_TTL_MS
    );
  }

  private async enforceFailedJoinBackoff(userId: string): Promise<void> {
    if (!this.kvCache?.isAvailable()) return;
    const key = `convoy:join_fail:${userId}`;
    const state = await this.kvCache
      .get<{ count?: number }>(key, true)
      .catch(() => null);
    if ((state?.count ?? 0) >= MAX_FAILED_JOIN_ATTEMPTS) {
      throw new HttpException(
        "Demasiados intentos fallidos de unión a caravanas. Intenta nuevamente en unos minutos.",
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }

  private async recordFailedJoinAttempt(userId: string): Promise<void> {
    if (!this.kvCache?.isAvailable()) return;
    const key = `convoy:join_fail:${userId}`;
    const state = await this.kvCache
      .get<{ count?: number }>(key, true)
      .catch(() => null);
    const nextCount = (state?.count ?? 0) + 1;
    await this.kvCache
      .set(key, { count: nextCount }, FAILED_JOIN_WINDOW_SEC, true)
      .catch(() => {});
  }

  private resolveInternalEdgeSecret(): string {
    const edgeSecret =
      this.configService
        .get<string>("INTERNAL_EDGE_SECRET", { infer: true })
        ?.trim() ?? "";
    if (edgeSecret.length < MIN_EDGE_SECRET_LENGTH) {
      throw new BadRequestException(
        "Secreto de firma Edge no configurado correctamente en el servidor",
      );
    }
    return edgeSecret;
  }

  private async evictRiderFromEdge(
    code: string,
    userId: string,
  ): Promise<void> {
    const edgeSecret =
      this.configService
        .get<string>("INTERNAL_EDGE_SECRET", { infer: true })
        ?.trim() ?? "";
    if (edgeSecret.length < MIN_EDGE_SECRET_LENGTH) return;
    try {
      const res = await fetch(
        `https://edge.bskmt.com/convoy/${encodeURIComponent(code)}/evict`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-edge-secret": edgeSecret,
          },
          body: JSON.stringify({ userId }),
          redirect: "manual",
          signal: AbortSignal.timeout(3000),
        },
      );
      await res.body?.cancel().catch(() => {});
    } catch (err: unknown) {
      this.logger.warn(
        `Edge convoy eviction failed (best-effort) for code=${code}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  async listConvoyGroups(userId: string) {
    const nowMs = Date.now();
    const minActiveDate = new Date(nowMs - CONVOY_INACTIVITY_TTL_MS);
    const groups = await this.convoyModel
      .find({
        "members.userId": userId,
        isActive: true,
        lastActivityAt: { $gte: minActiveDate },
      })
      .sort({ lastActivityAt: -1 })
      .limit(50)
      .lean();

    return groups.map((g) => {
      const myMember = g.members.find((m) => m.userId === userId);
      const freshPositions = this.filterFreshPositions(g.livePositions, nowMs);
      return {
        code: g.code,
        name: g.name,
        description: g.description,
        eventSlug: g.eventSlug,
        leaderUserId: g.leaderUserId,
        isLeader: g.leaderUserId === userId,
        isPinned: myMember?.pinned ?? false,
        memberCount: g.members.length,
        activeRidersCount: freshPositions.length,
        members: g.members.map((m) => toPublicConvoyMember(m, userId)),
        livePositions: freshPositions,
        lastActivityAt: g.lastActivityAt,
      };
    });
  }

  async createConvoyGroup(actor: TelemetryActor, dto: CreateConvoyGroupDto) {
    const activeOwnedCount = await this.convoyModel.countDocuments({
      leaderUserId: actor.userId,
      isActive: true,
    });
    if (activeOwnedCount >= MAX_ACTIVE_CONVOYS_PER_USER) {
      throw new BadRequestException(
        `Has alcanzado el máximo de ${MAX_ACTIVE_CONVOYS_PER_USER} caravanas activas.`,
      );
    }

    let code = generateHighEntropyConvoyCode();
    for (let attempt = 0; attempt < 5; attempt++) {
      const exists = await this.convoyModel.exists({ code });
      if (!exists) break;
      code = generateHighEntropyConvoyCode();
    }

    const now = new Date();
    const created = await this.convoyModel.create({
      code,
      name: dto.name.trim(),
      description: dto.description?.trim() ?? "",
      leaderUserId: actor.userId,
      eventSlug: dto.eventSlug?.trim() || null,
      isActive: true,
      lastActivityAt: now,
      members: [
        {
          userId: actor.userId,
          betterAuthId: actor.betterAuthId,
          displayName: actor.displayName,
          role: "leader",
          motorcycleName: dto.motorcycleName?.trim() || "Motocicleta BSK",
          plate: dto.plate?.trim().toUpperCase() || null,
          joinedAt: now,
          pinned: true,
          isAnonymous: Boolean(dto.isAnonymous),
        },
      ],
      livePositions: [],
    });

    return {
      code: created.code,
      name: created.name,
      description: created.description,
      eventSlug: created.eventSlug,
      leaderUserId: created.leaderUserId,
      isLeader: true,
      isPinned: true,
      memberCount: 1,
      members: created.members.map((m) =>
        toPublicConvoyMember(m, actor.userId),
      ),
      livePositions: [],
      realtimeChannel: `presence-convoy-${created.code}`,
    };
  }

  async joinConvoyGroup(actor: TelemetryActor, dto: JoinConvoyGroupDto) {
    await this.enforceFailedJoinBackoff(actor.userId);
    const code = this.normalizeConvoyCode(dto.code);
    const group = await this.convoyModel.findOne({ code, isActive: true });
    const nowMs = Date.now();
    if (!group || this.isGroupExpired(group.lastActivityAt, nowMs)) {
      if (group) {
        group.isActive = false;
        await group.save();
      }
      await this.recordFailedJoinAttempt(actor.userId);
      throw new NotFoundException(
        `No se encontró una caravana activa con el código ${code}`,
      );
    }

    const existing = group.members.find((m) => m.userId === actor.userId);
    if (!existing) {
      if (group.members.length >= MAX_CONVOY_MEMBERS) {
        throw new BadRequestException(
          `Esta caravana alcanzó el límite máximo de ${MAX_CONVOY_MEMBERS} pilotos.`,
        );
      }
      group.members.push({
        userId: actor.userId,
        betterAuthId: actor.betterAuthId,
        displayName: actor.displayName,
        role: "rider",
        motorcycleName: dto.motorcycleName?.trim() || "Motocicleta BSK",
        plate: dto.plate?.trim().toUpperCase() || null,
        joinedAt: new Date(nowMs),
        pinned: false,
        isAnonymous: Boolean(dto.isAnonymous),
      });
    } else if (dto.isAnonymous !== undefined) {
      existing.isAnonymous = Boolean(dto.isAnonymous);
      group.markModified("members");
    }
    group.lastActivityAt = new Date(nowMs);
    await group.save();

    const isAnonymous = existing
      ? Boolean(existing.isAnonymous)
      : Boolean(dto.isAnonymous);
    void this.birdRealtime?.publishToChannel(
      `presence-convoy-${code}`,
      "rider.joined",
      {
        userId: actor.userId,
        displayName: isAnonymous ? "Piloto Anónimo" : actor.displayName,
        motorcycleName: isAnonymous
          ? "Motocicleta"
          : dto.motorcycleName?.trim() || "Motocicleta BSK",
      },
    );

    const freshPositions = this.filterFreshPositions(
      group.livePositions,
      nowMs,
    );
    return {
      code: group.code,
      name: group.name,
      description: group.description,
      eventSlug: group.eventSlug,
      leaderUserId: group.leaderUserId,
      isLeader: group.leaderUserId === actor.userId,
      isPinned: existing?.pinned ?? false,
      memberCount: group.members.length,
      members: group.members.map((m) => toPublicConvoyMember(m, actor.userId)),
      livePositions: freshPositions,
      realtimeChannel: `presence-convoy-${group.code}`,
    };
  }

  async leaveConvoyGroup(userId: string, rawCode: string) {
    const code = this.normalizeConvoyCode(rawCode);
    // SEC-06: Only active members can leave, mutate lastActivityAt, or trigger rider.left broadcasts.
    const group = await this.convoyModel.findOne({
      code,
      isActive: true,
      "members.userId": userId,
    });
    if (!group) return { left: true };

    group.members = group.members.filter((m) => m.userId !== userId);
    group.livePositions = group.livePositions.filter(
      (p) => p.userId !== userId,
    );
    if (group.members.length === 0) {
      group.isActive = false;
    } else if (group.leaderUserId === userId) {
      group.leaderUserId = group.members[0].userId;
      group.members[0].role = "leader";
    }
    group.lastActivityAt = new Date();
    await group.save();

    void this.birdRealtime?.publishToChannel(
      `presence-convoy-${code}`,
      "rider.left",
      { userId },
    );
    void this.evictRiderFromEdge(code, userId);
    return { left: true };
  }

  async togglePinConvoyGroup(userId: string, rawCode: string, pinned: boolean) {
    const code = this.normalizeConvoyCode(rawCode);
    const group = await this.convoyModel.findOne({
      code,
      "members.userId": userId,
    });
    if (!group) {
      throw new NotFoundException("Grupo de convoy no encontrado");
    }
    group.members = group.members.map((m) =>
      m.userId === userId ? { ...m, pinned } : m,
    );
    group.markModified("members");
    await group.save();
    return { code, pinned };
  }

  async updateConvoyPosition(
    actor: TelemetryActor,
    rawCode: string,
    dto: UpdateConvoyPositionDto,
  ) {
    const code = this.normalizeConvoyCode(rawCode);
    const group = await this.convoyModel.findOne({
      code,
      isActive: true,
      "members.userId": actor.userId,
    });
    if (!group) {
      throw new ForbiddenException("No perteneces a este convoy activo");
    }

    const member = group.members.find((m) => m.userId === actor.userId)!;
    const isAnonymous = Boolean(dto.isAnonymous);
    if (member.isAnonymous !== isAnonymous) {
      member.isAnonymous = isAnonymous;
      group.markModified("members");
    }

    const now = new Date();
    const posEntry = toPublicConvoyPosition({
      userId: actor.userId,
      displayName: member.displayName,
      role: member.role,
      motorcycleName: member.motorcycleName,
      lat: dto.lat,
      lng: dto.lng,
      speedKmh: dto.speedKmh ?? 0,
      bearing: dto.bearing ?? 0,
      leanAngleDeg: dto.leanAngleDeg ?? 0,
      isTalking: Boolean(dto.isTalking),
      isSos: false,
      isAnonymous,
      updatedAt: now,
    });

    const freshOthers = this.filterFreshPositions(
      group.livePositions.filter((p) => p.userId !== actor.userId),
      now.getTime(),
    );
    group.livePositions = [...freshOthers, posEntry];
    group.lastActivityAt = now;
    group.markModified("livePositions");
    await group.save();

    void this.birdRealtime?.publishToChannel(
      `presence-convoy-${code}`,
      "rider.position",
      posEntry,
    );

    return {
      code,
      livePositions: group.livePositions.map(toPublicConvoyPosition),
      memberCount: group.members.length,
    };
  }

  async broadcastConvoySos(
    actor: TelemetryActor,
    rawCode: string,
    dto: ConvoySosDto,
  ) {
    const code = this.normalizeConvoyCode(rawCode);
    const group = await this.convoyModel.findOne({
      code,
      isActive: true,
      "members.userId": actor.userId,
    });
    if (!group) {
      throw new ForbiddenException("No perteneces a este convoy activo");
    }

    const member = group.members.find((m) => m.userId === actor.userId)!;
    const now = new Date();
    const displayName = member.isAnonymous
      ? "Piloto Anónimo"
      : member.displayName;
    const motorcycleName = member.isAnonymous
      ? "Motocicleta"
      : member.motorcycleName;
    const sosPayload = {
      code,
      userId: actor.userId,
      displayName,
      motorcycleName,
      lat: dto.lat,
      lng: dto.lng,
      message:
        dto.message?.trim() ||
        "¡SOS ACTIVADO! Piloto requiere asistencia inmediata en ruta.",
      timestamp: now.getTime(),
    };

    // Flag rider's live position as SOS
    const freshOthers = this.filterFreshPositions(
      group.livePositions.filter((p) => p.userId !== actor.userId),
      now.getTime(),
    );
    group.livePositions = [
      ...freshOthers,
      {
        userId: actor.userId,
        displayName,
        role: member.role,
        motorcycleName,
        lat: dto.lat,
        lng: dto.lng,
        speedKmh: 0,
        bearing: 0,
        leanAngleDeg: 0,
        isTalking: false,
        isSos: true,
        isAnonymous: false,
        updatedAt: now,
      },
    ];
    group.markModified("livePositions");
    await group.save();

    void this.birdRealtime?.publishToChannel(
      `presence-convoy-${code}`,
      "convoy.sos",
      sosPayload,
    );

    this.logger.warn(
      `Convoy SOS dispatched in ${code} by userId=${actor.userId}`,
    );

    return { dispatched: true, alert: sosPayload };
  }

  async mintIntercomEdgeToken(actor: TelemetryActor, rawCode: string) {
    const code = this.normalizeConvoyCode(rawCode);
    const group = await this.convoyModel
      .findOne({ code, isActive: true, "members.userId": actor.userId })
      .lean();
    if (!group || this.isGroupExpired(group.lastActivityAt, Date.now())) {
      throw new ForbiddenException(
        "Debes unirte a un convoy activo antes de conectar al intercomunicador",
      );
    }

    const member = group.members.find((m) => m.userId === actor.userId)!;
    // SEC-11: Strictly use dedicated INTERNAL_EDGE_SECRET (never fall back to BETTER_AUTH_SECRET).
    const edgeSecret = this.resolveInternalEdgeSecret();

    const { token, expiresAt } = signConvoyEdgeToken(
      {
        code,
        uid: actor.userId,
        name: member.displayName,
        role: member.role,
        moto: member.motorcycleName,
        anon: Boolean(member.isAnonymous),
      },
      edgeSecret,
    );

    return {
      code,
      wsUrl: `wss://edge.bskmt.com/convoy/${encodeURIComponent(code)}/ws`,
      token,
      expiresAt,
      realtimeChannel: `presence-convoy-${code}`,
    };
  }
}
