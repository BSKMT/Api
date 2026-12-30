import { createHmac } from "node:crypto";
import {
  All,
  BadRequestException,
  Body,
  Controller,
  Headers,
  HttpCode,
  HttpStatus,
  Logger,
  MethodNotAllowedException,
  Post,
  Req,
  ServiceUnavailableException,
  UnauthorizedException,
  UseGuards,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Throttle } from "@nestjs/throttler";
import type { Request } from "express";
import type { EnvironmentConfig } from "../../config/config.interface";
import { Public } from "../../common/decorators";
import { InternalEdgeSecretGuard } from "../../common/guards/internal-edge-secret.guard";
import { sanitizeForLog } from "../../common/utils/log-redact.util";
import { LogisticsService } from "../logistics.service";
import {
  isConstantTimeEqual,
  parseSafeWebhookJson,
  verifySkydropxWebhookSignature,
} from "../skydropx-webhook.helpers";

interface RawBodyRequest extends Request {
  rawBody?: Buffer;
}

interface QueuedSkydropxWebhookItem {
  id?: string;
  rawBody?: string;
  edgeHmac?: string;
  body?: {
    rawBody?: string;
    edgeHmac?: string;
  };
}

@Controller()
export class LogisticsWebhookController {
  private readonly logger = new Logger(LogisticsWebhookController.name);

  constructor(
    private readonly logisticsService: LogisticsService,
    private readonly configService: ConfigService<EnvironmentConfig>,
  ) {}

  private getWebhookSecret(): string {
    return (
      this.configService
        .get<string>("SKYDROPX_WEBHOOK_SECRET", { infer: true })
        ?.trim() ?? ""
    );
  }

  /**
   * Direct Skydropx Pro Webhook endpoint (`POST /api/logistics/skydropx/webhook`).
   * Strictly fail-closed when `SKYDROPX_WEBHOOK_SECRET` is unset and verifies
   * HMAC-SHA256 over the raw unparsed request bytes in constant time.
   */
  @Public()
  @Throttle({ default: { ttl: 60_000, limit: 120 } })
  @Post("logistics/skydropx/webhook")
  @HttpCode(HttpStatus.OK)
  async handleDirectWebhook(@Req() req: RawBodyRequest) {
    const secret = this.getWebhookSecret();
    if (!secret) {
      throw new ServiceUnavailableException(
        "Skydropx webhook verification secret is not configured",
      );
    }

    const rawBody =
      req.rawBody ??
      (typeof req.body === "string"
        ? Buffer.from(req.body, "utf8")
        : Buffer.alloc(0));
    if (rawBody.byteLength === 0) {
      throw new BadRequestException("Empty webhook payload");
    }

    const valid = verifySkydropxWebhookSignature(rawBody, req.headers, secret);
    if (!valid) {
      this.logger.warn("Rejected Skydropx webhook with invalid HMAC signature");
      throw new UnauthorizedException("Invalid webhook signature");
    }

    const parsed = parseSafeWebhookJson(rawBody.toString("utf8"));
    if (!parsed) {
      throw new BadRequestException("Malformed webhook JSON payload");
    }

    const result = await this.logisticsService.processWebhookEvent(
      rawBody,
      parsed,
    );
    return { received: true, ...result };
  }

  /**
   * Cloudflare Edge Gateway Queue batch processor (`POST /api/logistics/skydropx/webhook/batch`).
   * Protected by `InternalEdgeSecretGuard` AND independent `edgeHmac` verification bound to
   * `SKYDROPX_WEBHOOK_SECRET` so `INTERNAL_EDGE_SECRET` alone cannot forge Skydropx webhooks.
   */
  private extractBatchItems(body?: {
    batch?: QueuedSkydropxWebhookItem[];
    items?: QueuedSkydropxWebhookItem[];
  }): QueuedSkydropxWebhookItem[] {
    if (Array.isArray(body?.batch)) return body.batch.slice(0, 50);
    if (Array.isArray(body?.items)) return body.items.slice(0, 50);
    return [];
  }

  private async processQueuedWebhookItem(
    item: QueuedSkydropxWebhookItem,
    secret: string,
  ): Promise<{ processed: boolean; failedId: string | null }> {
    const itemId = typeof item?.id === "string" ? item.id : "";
    const inner = item?.body ?? item;
    const rawBodyStr = typeof inner?.rawBody === "string" ? inner.rawBody : "";
    const edgeHmac =
      typeof inner?.edgeHmac === "string" ? inner.edgeHmac.trim() : "";

    if (!rawBodyStr || !edgeHmac) {
      return { processed: false, failedId: null };
    }

    const expectedHmac = createHmac("sha256", secret)
      .update(rawBodyStr, "utf8")
      .digest("hex");
    if (!isConstantTimeEqual(edgeHmac.toLowerCase(), expectedHmac)) {
      this.logger.warn(
        `Skipping queued Skydropx webhook item=${sanitizeForLog(itemId)} with invalid edgeHmac`,
      );
      return { processed: false, failedId: null };
    }

    const parsed = parseSafeWebhookJson(rawBodyStr);
    if (!parsed) {
      return { processed: false, failedId: null };
    }

    try {
      await this.logisticsService.processWebhookEvent(
        Buffer.from(rawBodyStr, "utf8"),
        parsed,
      );
      return { processed: true, failedId: null };
    } catch (err: unknown) {
      this.logger.warn(
        `Queued Skydropx webhook processing failed for item=${sanitizeForLog(itemId)}: ${sanitizeForLog(err instanceof Error ? err.message : String(err))}`,
      );
      return { processed: false, failedId: itemId || null };
    }
  }

  @Public()
  @UseGuards(InternalEdgeSecretGuard)
  @Throttle({ default: { ttl: 60_000, limit: 60 } })
  @Post("logistics/skydropx/webhook/batch")
  @HttpCode(HttpStatus.OK)
  async handleEdgeWebhookBatch(
    @Body()
    body: {
      batch?: QueuedSkydropxWebhookItem[];
      items?: QueuedSkydropxWebhookItem[];
    },
  ) {
    const secret = this.getWebhookSecret();
    if (!secret) {
      throw new ServiceUnavailableException(
        "Skydropx webhook verification secret is not configured",
      );
    }

    const items = this.extractBatchItems(body);
    let processed = 0;
    const failedIds: string[] = [];

    for (const item of items) {
      const outcome = await this.processQueuedWebhookItem(item, secret);
      if (outcome.processed) processed += 1;
      if (outcome.failedId) failedIds.push(outcome.failedId);
    }

    return { received: true, processed, failedIds };
  }

  /**
   * Periodic tracking sweep cron (`GET|POST /api/internal/cron/logistics-tracking-sync`).
   * Automatically exempt from CSRF and CF_ORIGIN_SECRET via `/api/internal/cron/` prefix,
   * authenticated via `CRON_SECRET` or `INTERNAL_EDGE_SECRET` in constant time.
   */
  @Public()
  @Throttle({ default: { ttl: 60_000, limit: 10 } })
  @All("internal/cron/logistics-tracking-sync")
  @HttpCode(HttpStatus.OK)
  async sweepActiveShipmentsCron(
    @Req() req: Request,
    @Headers("x-cron-secret") headerSecret?: string,
    @Headers("x-edge-secret") edgeSecret?: string,
    @Headers("authorization") authorization?: string,
  ) {
    if (req.method !== "GET" && req.method !== "POST") {
      throw new MethodNotAllowedException("Only GET and POST are supported");
    }

    const expectedCron =
      this.configService.get<string>("CRON_SECRET", { infer: true })?.trim() ??
      "";
    const expectedEdge =
      this.configService
        .get<string>("INTERNAL_EDGE_SECRET", { infer: true })
        ?.trim() ?? "";

    const providedCron = (
      headerSecret ??
      (authorization?.startsWith("Bearer ")
        ? authorization.slice("Bearer ".length)
        : "")
    ).trim();
    const providedEdge = (edgeSecret ?? "").trim();

    const ok =
      isConstantTimeEqual(providedCron, expectedCron) ||
      isConstantTimeEqual(providedEdge, expectedEdge);
    if (!ok) {
      throw new UnauthorizedException("Invalid or missing cron secret");
    }

    const startedAt = Date.now();
    const result = await this.logisticsService.sweepActiveShipments();
    return { ok: true, ...result, elapsedMs: Date.now() - startedAt };
  }
}
