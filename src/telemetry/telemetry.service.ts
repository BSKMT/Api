import { Injectable, Logger, Optional } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { InjectModel } from "@nestjs/mongoose";
import type { Model } from "mongoose";
import { RiderTrip, type RiderTripDocument } from "./schemas/rider-trip.schema";
import {
  RiderSavedPlace,
  type RiderSavedPlaceDocument,
} from "./schemas/saved-place.schema";
import {
  ConvoyGroup,
  type ConvoyGroupDocument,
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
import { BirdRealtimeService } from "../bird/bird-realtime.service";
import { KvCacheService } from "../kv/kv-cache.service";
import type { EnvironmentConfig } from "../config/config.interface";
import type {
  ConvoyServiceDeps,
  TelemetryActor,
} from "./telemetry-convoy.helpers";
import {
  createUserConvoyGroup,
  joinUserConvoyGroup,
  leaveUserConvoyGroup,
  listUserConvoyGroups,
  toggleUserPinConvoyGroup,
} from "./telemetry-convoy-groups.helper";
import {
  broadcastUserConvoySos,
  mintUserIntercomEdgeToken,
  updateUserConvoyPosition,
} from "./telemetry-convoy-realtime.helper";
import {
  MAX_TRIPS_PER_USER,
  deleteUserSavedPlace,
  deleteUserTrip,
  getUserTripDetail,
  listUserSavedPlaces,
  listUserTrips,
  syncUserTripsBatch,
  updateUserTrip,
  upsertUserSavedPlace,
} from "./telemetry-trips.helper";

export {
  generateHighEntropyConvoyCode,
  toPublicConvoyMember,
  toPublicConvoyPosition,
  type PublicConvoyMember,
} from "./telemetry-convoy.helpers";
export type { TelemetryActor };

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

  private get convoyDeps(): ConvoyServiceDeps {
    return {
      convoyModel: this.convoyModel,
      configService: this.configService,
      logger: this.logger,
      birdRealtime: this.birdRealtime,
      kvCache: this.kvCache,
    };
  }

  // ── Trips (MongoDB Atlas Local-First Sync) ──────────────────────────

  async batchSyncTrips(
    userId: string,
    trips: SyncTripDto[],
  ): Promise<{
    syncedCount: number;
    syncedIds: string[];
    gamification: RiderGamificationSummary;
  }> {
    const syncedIds = await syncUserTripsBatch(this.tripModel, userId, trips);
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
    return listUserTrips(this.tripModel, userId, opts);
  }

  async getTripDetail(userId: string, clientRideId: string) {
    return getUserTripDetail(this.tripModel, userId, clientRideId);
  }

  async updateTrip(
    userId: string,
    clientRideId: string,
    dto: UpdateTripDto,
  ): Promise<Record<string, unknown>> {
    return updateUserTrip(this.tripModel, userId, clientRideId, dto);
  }

  async deleteTrip(
    userId: string,
    clientRideId: string,
  ): Promise<{ deleted: true }> {
    return deleteUserTrip(this.tripModel, userId, clientRideId);
  }

  // ── Saved Places ("Mis Lugares") ────────────────────────────────────

  async listSavedPlaces(userId: string) {
    return listUserSavedPlaces(this.placeModel, userId);
  }

  async upsertSavedPlace(userId: string, dto: UpsertSavedPlaceDto) {
    return upsertUserSavedPlace(this.placeModel, userId, dto);
  }

  async deleteSavedPlace(
    userId: string,
    clientId: string,
  ): Promise<{ deleted: true }> {
    return deleteUserSavedPlace(this.placeModel, userId, clientId);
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

  async listConvoyGroups(userId: string) {
    return listUserConvoyGroups(this.convoyModel, userId);
  }

  async createConvoyGroup(actor: TelemetryActor, dto: CreateConvoyGroupDto) {
    return createUserConvoyGroup(this.convoyModel, actor, dto);
  }

  async joinConvoyGroup(actor: TelemetryActor, dto: JoinConvoyGroupDto) {
    return joinUserConvoyGroup(this.convoyDeps, actor, dto);
  }

  async leaveConvoyGroup(userId: string, rawCode: string) {
    return leaveUserConvoyGroup(this.convoyDeps, userId, rawCode);
  }

  async togglePinConvoyGroup(userId: string, rawCode: string, pinned: boolean) {
    return toggleUserPinConvoyGroup(this.convoyModel, userId, rawCode, pinned);
  }

  async updateConvoyPosition(
    actor: TelemetryActor,
    rawCode: string,
    dto: UpdateConvoyPositionDto,
  ) {
    return updateUserConvoyPosition(this.convoyDeps, actor, rawCode, dto);
  }

  async broadcastConvoySos(
    actor: TelemetryActor,
    rawCode: string,
    dto: ConvoySosDto,
  ) {
    return broadcastUserConvoySos(this.convoyDeps, actor, rawCode, dto);
  }

  async mintIntercomEdgeToken(actor: TelemetryActor, rawCode: string) {
    return mintUserIntercomEdgeToken(this.convoyDeps, actor, rawCode);
  }
}
