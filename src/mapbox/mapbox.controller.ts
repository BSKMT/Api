import {
  Controller,
  Get,
  Query,
  Req,
  HttpCode,
  HttpStatus,
  BadRequestException,
  UseGuards,
} from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import type { Request } from "express";
import { SessionGuard } from "../auth/session.guard";
import { Public } from "../common/decorators";
import { MapboxService } from "./mapbox.service";
import {
  ReverseGeocodeQueryDto,
  ForwardGeocodeQueryDto,
  DirectionsQueryDto,
} from "./dto/geocode-query.dto";

interface AuthenticatedGeoRequest extends Request {
  user?: { userId?: string };
}

@Controller("geo")
@UseGuards(SessionGuard)
export class MapboxController {
  constructor(private readonly mapboxService: MapboxService) {}

  @Public()
  @Get("health")
  @HttpCode(HttpStatus.OK)
  health() {
    return { ok: true };
  }

  @Throttle({
    default: { ttl: 60000, limit: 20 },
    medium: { ttl: 10000, limit: 8 },
  })
  @Get("reverse")
  async reverseGeocode(
    @Req() req: AuthenticatedGeoRequest,
    @Query() query: ReverseGeocodeQueryDto,
  ) {
    if (query.lat == null || query.lng == null) {
      throw new BadRequestException("Coordenadas requeridas (lat, lng)");
    }
    await this.mapboxService.enforceUserGeoQuota(req.user?.userId);
    const result = await this.mapboxService.reverseGeocode(
      query.lat,
      query.lng,
    );
    return { success: Boolean(result), data: result };
  }

  @Throttle({
    default: { ttl: 60000, limit: 20 },
    medium: { ttl: 10000, limit: 8 },
  })
  @Get("geocode")
  async forwardGeocode(
    @Req() req: AuthenticatedGeoRequest,
    @Query() query: ForwardGeocodeQueryDto,
  ) {
    if (!query.q?.trim()) {
      throw new BadRequestException("Término de búsqueda requerido (q)");
    }
    await this.mapboxService.enforceUserGeoQuota(req.user?.userId);
    const result = await this.mapboxService.forwardGeocode(query.q);
    return { success: Boolean(result), data: result };
  }

  @Throttle({
    default: { ttl: 60000, limit: 15 },
    medium: { ttl: 10000, limit: 5 },
  })
  @Get("directions")
  async getDirections(
    @Req() req: AuthenticatedGeoRequest,
    @Query() query: DirectionsQueryDto,
  ) {
    await this.mapboxService.enforceUserGeoQuota(req.user?.userId);
    const origin: [number, number] = [query.originLng, query.originLat];
    const destination: [number, number] = [query.destLng, query.destLat];
    const result = await this.mapboxService.getRouteDirections(
      origin,
      destination,
    );
    return { success: Boolean(result), data: result };
  }
}
