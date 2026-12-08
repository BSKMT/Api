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
import { Public } from "../../common/decorators";
import type { EnvironmentConfig } from "../../config/config.interface";
import { InventorySyncService } from "../inventory-sync.service";

function constantTimeMatch(provided: string, expected: string): boolean {
  if (!provided || !expected) return false;
  const a = createHash("sha256").update(provided).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

/**
 * Cron interno de sincronización bidireccional de inventario con Alegra POS.
 * Invocado cada 2 minutos por Cloudflare Edge Gateway (`x-edge-secret` o `x-cron-secret`)
 * y como respaldo por Vercel Cron (`CRON_SECRET`).
 */
@Controller("internal/cron")
export class InventoryCronController {
  private readonly logger = new Logger(InventoryCronController.name);

  constructor(
    private readonly syncService: InventorySyncService,
    private readonly configService: ConfigService<EnvironmentConfig>,
  ) {}

  @Public()
  @Throttle({
    default: { ttl: 60000, limit: 10 },
    short: { ttl: 1000, limit: 2 },
    medium: { ttl: 10000, limit: 4 },
    long: { ttl: 60000, limit: 10 },
  })
  @All("alegra-inventory-sync")
  @HttpCode(HttpStatus.OK)
  async runAlegraInventorySync(
    @Req() req: Request,
    @Headers("x-cron-secret") cronHeader?: string,
    @Headers("x-edge-secret") edgeHeader?: string,
    @Headers("authorization") authorization?: string,
  ) {
    if (req.method !== "GET" && req.method !== "POST") {
      throw new MethodNotAllowedException("Only GET and POST are supported");
    }
    this.assertAuthorized(cronHeader, edgeHeader, authorization);
    const result = await this.syncService.reconcileAllFromAlegra("cron");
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
        "Unauthorized alegra-inventory-sync cron invocation — rejected",
      );
      throw new UnauthorizedException("Invalid or missing cron/edge secret");
    }
  }
}
