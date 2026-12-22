import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import type { Request } from "express";
import { SessionGuard } from "../auth/session.guard";
import { ensureString } from "../common/utils/sanitize-query.util";
import {
  BatchSyncTripsDto,
  ConvoySosDto,
  CreateConvoyGroupDto,
  JoinConvoyGroupDto,
  PinConvoyGroupDto,
  UpdateConvoyPositionDto,
  UpdateTripDto,
  UpsertSavedPlaceDto,
} from "./dto/telemetry.dto";
import { TelemetryService, type TelemetryActor } from "./telemetry.service";
import {
  COLOMBIA_SPEED_CAMERAS,
  SPEED_CAMERAS_SOURCE,
  SPEED_CAMERAS_VERSION,
} from "./speed-cameras-colombia.data";

interface AuthenticatedTelemetryRequest extends Request {
  user: {
    userId: string;
    betterAuthId: string;
    name?: string | null;
    email?: string;
  };
}

function toActor(req: AuthenticatedTelemetryRequest): TelemetryActor {
  const rawName = req.user.name?.replace(/[\r\n\t]+/g, " ").trim() ?? "";
  // SEC-07: Never fall back to email local-part (prevents leaking personal email PII in convoys).
  const displayName =
    rawName && !rawName.includes("@") ? rawName.slice(0, 60) : "Piloto BSK";
  return {
    userId: req.user.userId,
    betterAuthId: req.user.betterAuthId,
    displayName,
  };
}

@Controller("telemetry")
@UseGuards(SessionGuard)
export class TelemetryController {
  constructor(private readonly telemetryService: TelemetryService) {}

  @Get("bootstrap")
  @Throttle({ default: { ttl: 60000, limit: 30 } })
  async getBootstrap(@Req() req: AuthenticatedTelemetryRequest) {
    return this.telemetryService.getBootstrap(req.user.userId);
  }

  @Get("trips")
  async listTrips(
    @Req() req: AuthenticatedTelemetryRequest,
    @Query("transportMode") transportMode?: unknown,
    @Query("motorcycleId") motorcycleId?: unknown,
    @Query("limit") limit?: unknown,
  ) {
    const parsedLimit =
      typeof limit === "string" ? Number.parseInt(limit, 10) : undefined;
    return this.telemetryService.listTrips(req.user.userId, {
      transportMode: ensureString(transportMode),
      motorcycleId: ensureString(motorcycleId),
      limit: Number.isFinite(parsedLimit) ? parsedLimit : undefined,
    });
  }

  @Get("trips/:clientRideId")
  async getTripDetail(
    @Req() req: AuthenticatedTelemetryRequest,
    @Param("clientRideId") clientRideId: string,
  ) {
    return this.telemetryService.getTripDetail(req.user.userId, clientRideId);
  }

  @Post("trips/sync")
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { ttl: 60000, limit: 10 } })
  async batchSyncTrips(
    @Req() req: AuthenticatedTelemetryRequest,
    @Body() dto: BatchSyncTripsDto,
  ) {
    return this.telemetryService.batchSyncTrips(req.user.userId, dto.trips);
  }

  @Patch("trips/:clientRideId")
  async updateTrip(
    @Req() req: AuthenticatedTelemetryRequest,
    @Param("clientRideId") clientRideId: string,
    @Body() dto: UpdateTripDto,
  ): Promise<Record<string, unknown>> {
    return this.telemetryService.updateTrip(req.user.userId, clientRideId, dto);
  }

  @Delete("trips/:clientRideId")
  async deleteTrip(
    @Req() req: AuthenticatedTelemetryRequest,
    @Param("clientRideId") clientRideId: string,
  ) {
    return this.telemetryService.deleteTrip(req.user.userId, clientRideId);
  }

  @Get("places")
  async listSavedPlaces(@Req() req: AuthenticatedTelemetryRequest) {
    return this.telemetryService.listSavedPlaces(req.user.userId);
  }

  @Post("places")
  @HttpCode(HttpStatus.OK)
  async upsertSavedPlace(
    @Req() req: AuthenticatedTelemetryRequest,
    @Body() dto: UpsertSavedPlaceDto,
  ) {
    return this.telemetryService.upsertSavedPlace(req.user.userId, dto);
  }

  @Delete("places/:clientId")
  async deleteSavedPlace(
    @Req() req: AuthenticatedTelemetryRequest,
    @Param("clientId") clientId: string,
  ) {
    return this.telemetryService.deleteSavedPlace(req.user.userId, clientId);
  }

  @Get("gamification")
  async getGamification(@Req() req: AuthenticatedTelemetryRequest) {
    return this.telemetryService.getGamification(req.user.userId);
  }

  /**
   * Public/authenticated dataset of official Colombian ANSV SAST speed cameras
   * ("Cámaras Salvavidas"). Served from local server catalog at $0 external API cost
   * so Android caches it offline for passive Cockpit proximity warnings.
   */
  @Get("speed-cameras")
  @Throttle({ default: { ttl: 60000, limit: 30 } })
  getSpeedCameras(
    @Query("department") department?: unknown,
    @Query("city") city?: unknown,
  ) {
    const deptFilter = ensureString(department)?.trim().toLowerCase() ?? "";
    const cityFilter = ensureString(city)?.trim().toLowerCase() ?? "";
    const cameras = COLOMBIA_SPEED_CAMERAS.filter((cam) => {
      if (deptFilter && !cam.department.toLowerCase().includes(deptFilter)) {
        return false;
      }
      if (cityFilter && !cam.city.toLowerCase().includes(cityFilter)) {
        return false;
      }
      return true;
    });
    return {
      version: SPEED_CAMERAS_VERSION,
      source: SPEED_CAMERAS_SOURCE,
      count: cameras.length,
      cameras,
    };
  }

  // ── Convoy & Intercom Endpoints ─────────────────────────────────────

  @Get("convoy/groups")
  async listConvoyGroups(@Req() req: AuthenticatedTelemetryRequest) {
    return this.telemetryService.listConvoyGroups(req.user.userId);
  }

  @Post("convoy/groups")
  @HttpCode(HttpStatus.CREATED)
  @Throttle({ default: { ttl: 60000, limit: 15 } })
  async createConvoyGroup(
    @Req() req: AuthenticatedTelemetryRequest,
    @Body() dto: CreateConvoyGroupDto,
  ) {
    return this.telemetryService.createConvoyGroup(toActor(req), dto);
  }

  @Post("convoy/groups/join")
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { ttl: 60000, limit: 10 } })
  async joinConvoyGroup(
    @Req() req: AuthenticatedTelemetryRequest,
    @Body() dto: JoinConvoyGroupDto,
  ) {
    return this.telemetryService.joinConvoyGroup(toActor(req), dto);
  }

  @Post("convoy/groups/:code/leave")
  @HttpCode(HttpStatus.OK)
  async leaveConvoyGroup(
    @Req() req: AuthenticatedTelemetryRequest,
    @Param("code") code: string,
  ) {
    return this.telemetryService.leaveConvoyGroup(req.user.userId, code);
  }

  @Patch("convoy/groups/:code/pin")
  async pinConvoyGroup(
    @Req() req: AuthenticatedTelemetryRequest,
    @Param("code") code: string,
    @Body() dto: PinConvoyGroupDto,
  ) {
    return this.telemetryService.togglePinConvoyGroup(
      req.user.userId,
      code,
      dto.pinned,
    );
  }

  @Post("convoy/groups/:code/position")
  @HttpCode(HttpStatus.OK)
  @Throttle({
    default: { ttl: 60000, limit: 60 },
    short: { ttl: 1000, limit: 2 },
    medium: { ttl: 10000, limit: 10 },
  })
  async updateConvoyPosition(
    @Req() req: AuthenticatedTelemetryRequest,
    @Param("code") code: string,
    @Body() dto: UpdateConvoyPositionDto,
  ) {
    return this.telemetryService.updateConvoyPosition(toActor(req), code, dto);
  }

  @Post("convoy/groups/:code/sos")
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { ttl: 60000, limit: 10 } })
  async broadcastConvoySos(
    @Req() req: AuthenticatedTelemetryRequest,
    @Param("code") code: string,
    @Body() dto: ConvoySosDto,
  ) {
    return this.telemetryService.broadcastConvoySos(toActor(req), code, dto);
  }

  @Post("convoy/groups/:code/intercom/token")
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { ttl: 60000, limit: 12 } })
  async mintIntercomToken(
    @Req() req: AuthenticatedTelemetryRequest,
    @Param("code") code: string,
  ) {
    return this.telemetryService.mintIntercomEdgeToken(toActor(req), code);
  }
}
