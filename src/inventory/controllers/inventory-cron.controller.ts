import {
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Logger,
  Post,
  UnauthorizedException,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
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
  @Get("alegra-inventory-sync")
  @Post("alegra-inventory-sync")
  @HttpCode(HttpStatus.OK)
  async runAlegraInventorySync(
    @Headers("x-cron-secret") cronHeader?: string,
    @Headers("x-edge-secret") edgeHeader?: string,
    @Headers("authorization") authorization?: string,
  ) {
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
