import {
  BadRequestException,
  ForbiddenException,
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
import type { EnvironmentConfig } from "../config/config.interface";

const LIVE_POSITION_TTL_MS = 5 * 60 * 1000; // 5 min freshness window
const CONVOY_CODE_PATTERN = /^[A-Z0-9-]{4,24}$/;

export interface TelemetryActor {
  userId: string;
  betterAuthId: string;
  displayName: string;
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

    for (const dto of trips) {
      const cleanClientId = dto.clientRideId.trim();
      if (!cleanClientId) continue;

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

    const limit = Math.min(Math.max(opts?.limit ?? 200, 1), 500);
    const projection = opts?.includePoints ? undefined : { pointsSample: 0 };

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

  async updateTrip(userId: string, clientRideId: string, dto: UpdateTripDto) {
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
        { new: true, projection: { pointsSample: 0 } },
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
      .limit(200)
      .lean();
  }

  async upsertSavedPlace(userId: string, dto: UpsertSavedPlaceDto) {
    const cleanClientId = dto.clientId.trim();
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
        .lean(),
      this.placeModel.countDocuments({ userId }),
      this.convoyModel
        .find({ "members.userId": userId }, { leaderUserId: 1 })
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
    const [trips, places, gamification, convoys] = await Promise.all([
      this.listTrips(userId, { limit: 300, includePoints: false }),
      this.listSavedPlaces(userId),
      this.getGamification(userId),
      this.listConvoyGroups(userId),
    ]);

    const roamPolylines = trips
      .filter((t) => Boolean(t.encodedPolyline))
      .map((t) => ({
        clientRideId: t.clientRideId,
        transportMode: t.transportMode,
        encodedPolyline: t.encodedPolyline,
        avgSpeedKmh: t.avgSpeedKmh,
        maxSpeedKmh: t.maxSpeedKmh,
        startTimeMillis: t.startTimeMillis,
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

  private generateConvoyCode(): string {
    const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    const bytes = randomBytes(4);
    let suffix = "";
    for (let i = 0; i < 4; i++) {
      suffix += alphabet[bytes[i] % alphabet.length];
    }
    return `BSK-${suffix}`;
  }

  private normalizeConvoyCode(raw: string): string {
    const clean = raw.trim().toUpperCase();
    if (!CONVOY_CODE_PATTERN.test(clean)) {
      throw new BadRequestException("Código de convoy inválido (ej. BSK-7K9P)");
    }
    return clean;
  }

  private filterFreshPositions(
    positions: ConvoyLivePosition[],
    nowMs = Date.now(),
  ): ConvoyLivePosition[] {
    return (positions ?? []).filter(
      (p) => nowMs - new Date(p.updatedAt).getTime() <= LIVE_POSITION_TTL_MS,
    );
  }

  async listConvoyGroups(userId: string) {
    const groups = await this.convoyModel
      .find({ "members.userId": userId, isActive: true })
      .sort({ lastActivityAt: -1 })
      .limit(50)
      .lean();

    const nowMs = Date.now();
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
        members: g.members,
        livePositions: freshPositions,
        lastActivityAt: g.lastActivityAt,
      };
    });
  }

  async createConvoyGroup(actor: TelemetryActor, dto: CreateConvoyGroupDto) {
    let code = this.generateConvoyCode();
    for (let attempt = 0; attempt < 5; attempt++) {
      const exists = await this.convoyModel.exists({ code });
      if (!exists) break;
      code = this.generateConvoyCode();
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
          isAnonymous: false,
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
      members: created.members,
      livePositions: [],
      realtimeChannel: `presence-convoy-${created.code}`,
    };
  }

  async joinConvoyGroup(actor: TelemetryActor, dto: JoinConvoyGroupDto) {
    const code = this.normalizeConvoyCode(dto.code);
    const group = await this.convoyModel.findOne({ code, isActive: true });
    if (!group) {
      throw new NotFoundException(
        `No se encontró una caravana activa con el código ${code}`,
      );
    }

    const existing = group.members.find((m) => m.userId === actor.userId);
    if (!existing) {
      group.members.push({
        userId: actor.userId,
        betterAuthId: actor.betterAuthId,
        displayName: actor.displayName,
        role: "rider",
        motorcycleName: dto.motorcycleName?.trim() || "Motocicleta BSK",
        plate: dto.plate?.trim().toUpperCase() || null,
        joinedAt: new Date(),
        pinned: false,
        isAnonymous: false,
      });
    }
    group.lastActivityAt = new Date();
    await group.save();

    void this.birdRealtime?.publishToChannel(
      `presence-convoy-${code}`,
      "rider.joined",
      {
        userId: actor.userId,
        displayName: actor.displayName,
        motorcycleName: dto.motorcycleName?.trim() || "Motocicleta BSK",
      },
    );

    const freshPositions = this.filterFreshPositions(group.livePositions);
    return {
      code: group.code,
      name: group.name,
      description: group.description,
      eventSlug: group.eventSlug,
      leaderUserId: group.leaderUserId,
      isLeader: group.leaderUserId === actor.userId,
      isPinned: existing?.pinned ?? false,
      memberCount: group.members.length,
      members: group.members,
      livePositions: freshPositions,
      realtimeChannel: `presence-convoy-${group.code}`,
    };
  }

  async leaveConvoyGroup(userId: string, rawCode: string) {
    const code = this.normalizeConvoyCode(rawCode);
    const group = await this.convoyModel.findOne({ code });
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
    const now = new Date();
    const posEntry: ConvoyLivePosition = {
      userId: actor.userId,
      displayName: dto.isAnonymous ? "Piloto Anónimo" : member.displayName,
      role: member.role,
      motorcycleName: member.motorcycleName,
      lat: dto.lat,
      lng: dto.lng,
      speedKmh: dto.speedKmh ?? 0,
      bearing: dto.bearing ?? 0,
      leanAngleDeg: dto.leanAngleDeg ?? 0,
      isTalking: Boolean(dto.isTalking),
      isSos: false,
      isAnonymous: Boolean(dto.isAnonymous),
      updatedAt: now,
    };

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
      livePositions: group.livePositions,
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
    const sosPayload = {
      code,
      userId: actor.userId,
      displayName: member.displayName,
      motorcycleName: member.motorcycleName,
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
        displayName: member.displayName,
        role: member.role,
        motorcycleName: member.motorcycleName,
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
    if (!group) {
      throw new ForbiddenException(
        "Debes unirte al convoy antes de conectar al intercomunicador",
      );
    }

    const member = group.members.find((m) => m.userId === actor.userId)!;
    const edgeSecret =
      this.configService.get<string>("INTERNAL_EDGE_SECRET", { infer: true }) ||
      this.configService.get<string>("BETTER_AUTH_SECRET", { infer: true }) ||
      "";
    if (!edgeSecret) {
      throw new BadRequestException(
        "Secreto de firma Edge no configurado en el servidor",
      );
    }

    const { token, expiresAt } = signConvoyEdgeToken(
      {
        code,
        uid: actor.userId,
        name: member.displayName,
        role: member.role,
        moto: member.motorcycleName,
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
