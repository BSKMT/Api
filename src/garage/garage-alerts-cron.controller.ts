import {
  All,
  Controller,
  Headers,
  HttpCode,
  HttpStatus,
  Logger,
  MethodNotAllowedException,
  Req,
  UnauthorizedException,
} from "@nestjs/common";
import type { Request } from "express";
import { ConfigService } from "@nestjs/config";
import { Throttle } from "@nestjs/throttler";
import { createHash, timingSafeEqual } from "node:crypto";
import { Public } from "../common/decorators";
import type { EnvironmentConfig } from "../config/config.interface";
import { GarageService } from "./garage.service";

function constantTimeMatch(provided: string, expected: string): boolean {
  if (!provided || !expected) return false;
  const a = createHash("sha256").update(provided).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

/**
 * Cron interno de alertas proactivas de vencimiento de documentos del Garaje
 * (SOAT, RTM, Licencia y Póliza Voluntaria Integral) a 30 / 15 / 7 / 1 días.
 *
 * REGLA DE COSTOS: Lee ÚNICAMENTE fechas ya guardadas en MongoDB Atlas.
 * NUNCA invoca Verifik ($0 USD en créditos externos).
 */
@Controller("garage/internal/cron")
export class GarageAlertsCronController {
  private readonly logger = new Logger(GarageAlertsCronController.name);

  constructor(
    private readonly garageService: GarageService,
    private readonly configService: ConfigService<EnvironmentConfig>,
  ) {}

  @Public()
  @Throttle({
    default: { ttl: 60000, limit: 6 },
    short: { ttl: 1000, limit: 2 },
  })
  @All("document-alerts")
  @HttpCode(HttpStatus.OK)
  async runDocumentExpiryAlerts(
    @Req() req: Request,
    @Headers("x-cron-secret") cronHeader?: string,
    @Headers("x-edge-secret") edgeHeader?: string,
    @Headers("authorization") authorization?: string,
  ) {
    if (req.method !== "GET" && req.method !== "POST") {
      throw new MethodNotAllowedException("Only GET and POST are supported");
    }
    this.assertAuthorized(cronHeader, edgeHeader, authorization);
    const result = await this.garageService.dispatchDocumentExpiryAlerts();
    return { ok: true, ...result };
  }

  private assertAuthorized(
    cronHeader?: string,
    edgeHeader?: string,
    authorization?: string,
  ): void {
    const cronSecret =
      this.configService.get<string>("CRON_SECRET", { infer: true })?.trim() ??
      "";
    const edgeSecret =
      this.configService
        .get<string>("INTERNAL_EDGE_SECRET", { infer: true })
        ?.trim() ?? "";

    const bearer = authorization?.startsWith("Bearer ")
      ? authorization.slice("Bearer ".length).trim()
      : "";

    const cronOk =
      Boolean(cronSecret) &&
      (constantTimeMatch(cronHeader?.trim() ?? "", cronSecret) ||
        constantTimeMatch(bearer, cronSecret));
    const edgeOk =
      Boolean(edgeSecret) &&
      constantTimeMatch(edgeHeader?.trim() ?? "", edgeSecret);

    if (!cronOk && !edgeOk) {
      this.logger.warn(
        "Unauthorized garage document-alerts cron invocation — rejected",
      );
      throw new UnauthorizedException("Invalid or missing cron/edge secret");
    }
  }
}
