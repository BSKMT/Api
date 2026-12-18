import {
  Controller,
  Get,
  Post,
  Req,
  Body,
  HttpCode,
  HttpStatus,
  Logger,
  ForbiddenException,
  BadRequestException,
  ServiceUnavailableException,
  Inject,
  Optional,
  UseGuards,
  forwardRef,
} from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import { InjectModel } from "@nestjs/mongoose";
import type { Model } from "mongoose";
import type { Request } from "express";
import { SessionGuard } from "../auth/session.guard";
import { getMongoDb } from "../auth/better-auth";
import {
  ConvoyGroup,
  type ConvoyGroupDocument,
} from "../telemetry/schemas/convoy-group.schema";
import { BirdRealtimeService } from "./bird-realtime.service";
import { BirdService } from "./bird.service";
import { TicketsService } from "../tickets/tickets.service";
import { KvCacheService } from "../kv/kv-cache.service";
import {
  SecurityAuditService,
  AuditSeverity,
} from "../common/audit/security-audit.service";
import { Public } from "../common/decorators/public.decorator";
import { sanitizeForLog } from "../common/utils/log-redact.util";
import { AuthMemberDto, AuthChannelDto } from "./bird-realtime.dto";
import {
  signMemberAuth,
  signChannelAuth,
  processBirdWebhookEvent,
  assertChannelAuthorized,
  extractConvoyChannelCode,
} from "./bird-realtime.helpers";

export { AuthMemberDto, AuthChannelDto };

const WEBHOOK_DEDUP_TTL_SECONDS = 86_400; // 24 hours
const MAX_LOCAL_DEDUP_ENTRIES = 500;
const BIRD_WEBHOOK_DEDUP_COLLECTION = "bird_webhook_dedup";

function isDuplicateKeyError(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    (err as { code?: unknown }).code === 11000
  );
}

@Controller()
@UseGuards(SessionGuard)
export class BirdRealtimeController {
  private readonly logger = new Logger(BirdRealtimeController.name);
  private readonly seenWebhookIds = new Map<string, number>();
  private dedupIndexesReady: Promise<void> | null = null;

  constructor(
    private readonly realtimeService: BirdRealtimeService,
    private readonly birdService: BirdService,
    @Optional()
    @Inject(forwardRef(() => TicketsService))
    private readonly ticketsService?: TicketsService,
    @Optional()
    private readonly kvCache?: KvCacheService,
    @Optional()
    private readonly securityAuditService?: SecurityAuditService,
    @Optional()
    @InjectModel(ConvoyGroup.name)
    private readonly convoyModel?: Model<ConvoyGroupDocument>,
  ) {}

  private extractWebhookId(req: Request): string | null {
    const raw = req.headers["webhook-id"];
    const val = Array.isArray(raw) ? raw[0] : raw;
    if (typeof val !== "string") return null;
    const trimmed = val.trim();
    return trimmed.length > 0 && trimmed.length <= 128 ? trimmed : null;
  }

  private ensureDedupIndexes(): Promise<void> {
    this.dedupIndexesReady ??= (async () => {
      try {
        const col = getMongoDb().collection(BIRD_WEBHOOK_DEDUP_COLLECTION);
        await col.createIndexes([
          { key: { webhookId: 1 }, unique: true },
          { key: { expiresAt: 1 }, expireAfterSeconds: 0 },
        ]);
      } catch (err: unknown) {
        this.dedupIndexesReady = null;
        this.logger.warn(
          `Bird webhook dedup index setup deferred: ${sanitizeForLog(err instanceof Error ? err.message : String(err))}`,
        );
      }
    })();
    return this.dedupIndexesReady;
  }

  private async tryClaimMongoWebhookDedup(
    webhookId: string,
    now: number,
  ): Promise<"claimed" | "duplicate" | null> {
    if (!process.env.MONGODB_URI) {
      return null;
    }
    try {
      await this.ensureDedupIndexes();
      const col = getMongoDb().collection(BIRD_WEBHOOK_DEDUP_COLLECTION);
      await col.insertOne({
        webhookId,
        createdAt: new Date(now),
        expiresAt: new Date(now + WEBHOOK_DEDUP_TTL_SECONDS * 1000),
      });
      this.rememberLocalWebhookId(webhookId);
      return "claimed";
    } catch (err: unknown) {
      if (isDuplicateKeyError(err)) {
        this.rememberLocalWebhookId(webhookId);
        return "duplicate";
      }
      this.logger.warn(
        `MongoDB webhook dedup fallback to KV/local: ${sanitizeForLog(err instanceof Error ? err.message : String(err))}`,
      );
      return null;
    }
  }

  private async isDuplicateInKvDedup(webhookId: string): Promise<boolean> {
    if (!this.kvCache) {
      return false;
    }
    try {
      const seen = await this.kvCache.get<boolean>(
        `bird:wh:${webhookId}`,
        true,
      );
      if (seen === true) {
        return true;
      }
      await this.kvCache
        .set(`bird:wh:${webhookId}`, true, WEBHOOK_DEDUP_TTL_SECONDS, true)
        .catch(() => {});
    } catch {
      // Degrade gracefully when KV is unavailable
    }
    return false;
  }

  /**
   * AUD-09: Atomic cross-instance deduplication via MongoDB unique index (with graceful
   * KV + local fallback when MongoDB is unavailable in isolated unit tests).
   */
  private async claimWebhookDedup(
    webhookId: string,
  ): Promise<"claimed" | "duplicate"> {
    const now = Date.now();
    const localExp = this.seenWebhookIds.get(webhookId);
    if (localExp && localExp > now) {
      return "duplicate";
    }
    if (localExp) {
      this.seenWebhookIds.delete(webhookId);
    }

    const mongoResult = await this.tryClaimMongoWebhookDedup(webhookId, now);
    if (mongoResult) {
      return mongoResult;
    }

    if (await this.isDuplicateInKvDedup(webhookId)) {
      this.rememberLocalWebhookId(webhookId);
      return "duplicate";
    }

    this.rememberLocalWebhookId(webhookId);
    return "claimed";
  }

  private rememberLocalWebhookId(webhookId: string): void {
    if (this.seenWebhookIds.size >= MAX_LOCAL_DEDUP_ENTRIES) {
      const oldest = this.seenWebhookIds.keys().next().value;
      if (oldest !== undefined) {
        this.seenWebhookIds.delete(oldest);
      }
    }
    this.seenWebhookIds.set(
      webhookId,
      Date.now() + WEBHOOK_DEDUP_TTL_SECONDS * 1000,
    );
  }

  private async releaseWebhookDedup(webhookId: string): Promise<void> {
    this.seenWebhookIds.delete(webhookId);
    if (process.env.MONGODB_URI) {
      await getMongoDb()
        .collection(BIRD_WEBHOOK_DEDUP_COLLECTION)
        .deleteOne({ webhookId })
        .catch(() => {});
    }
    if (this.kvCache) {
      await this.kvCache.delete(`bird:wh:${webhookId}`, true).catch(() => {});
    }
  }

  @Public()
  @Throttle({
    default: { ttl: 60000, limit: 60 },
    short: { ttl: 1000, limit: 15 },
    medium: { ttl: 10000, limit: 30 },
    long: { ttl: 60000, limit: 120 },
  })
  @Get("bird/config")
  @HttpCode(HttpStatus.OK)
  getConfig(): { key: string | null; region: string } {
    return {
      key: this.realtimeService.getKey(),
      region: this.realtimeService.getRegion(),
    };
  }

  @Throttle({
    default: { ttl: 60000, limit: 30 },
    medium: { ttl: 10000, limit: 10 },
  })
  @Post("bird/auth/member")
  @HttpCode(HttpStatus.OK)
  authMember(
    @Req()
    req: Request & {
      user?: {
        betterAuthId?: string;
        role?: string;
        name?: string;
        email?: string;
      };
    },
    @Body() body: AuthMemberDto,
  ): { auth: string; member_data: string } {
    const betterAuthId = req.user?.betterAuthId;
    if (!betterAuthId) {
      throw new ForbiddenException("No authenticated user");
    }

    const connectionId = body?.connection_id;
    if (!connectionId || typeof connectionId !== "string") {
      throw new BadRequestException("connection_id is required");
    }

    const key = this.realtimeService.getKey();
    const secret = this.realtimeService.getSecret();
    if (!key || !secret) {
      this.logger.warn(
        "authMember: Realtime not configured — cannot sign member identity.",
      );
      throw new ForbiddenException("Realtime not configured");
    }

    const role = req.user?.role ?? "user";
    const displayName = req.user?.name ?? "";

    const result = signMemberAuth(
      key,
      secret,
      connectionId,
      betterAuthId,
      role,
      displayName,
    );

    this.logger.debug(
      `authMember: signed member identity for betterAuthId=${betterAuthId.slice(0, 8)}...`,
    );

    return result;
  }

  @Throttle({
    default: { ttl: 60000, limit: 40 },
    medium: { ttl: 10000, limit: 12 },
  })
  @Post("bird/auth/channel")
  @HttpCode(HttpStatus.OK)
  async authChannel(
    @Req()
    req: Request & {
      user?: {
        betterAuthId?: string;
        role?: string;
        name?: string;
        email?: string;
      };
    },
    @Body() body: AuthChannelDto,
  ): Promise<{ auth: string; member_data?: string }> {
    const betterAuthId = req.user?.betterAuthId;
    if (!betterAuthId) {
      throw new ForbiddenException("No authenticated user");
    }

    const connectionId = body?.connection_id;
    const channelName = body?.channel_name;
    if (!connectionId || typeof connectionId !== "string") {
      throw new BadRequestException("connection_id is required");
    }
    if (!channelName || typeof channelName !== "string") {
      throw new BadRequestException("channel_name is required");
    }

    const key = this.realtimeService.getKey();
    const secret = this.realtimeService.getSecret();
    if (!key || !secret) {
      throw new ForbiddenException("Realtime not configured");
    }

    if (
      !channelName.startsWith("private-") &&
      !channelName.startsWith("presence-")
    ) {
      throw new ForbiddenException("Channel does not require authorization");
    }

    const role = req.user?.role ?? "user";
    const displayName = req.user?.name ?? "";
    const typedUser = req.user as {
      userId?: string;
      adminPermissions?: string[];
      authPortal?: string;
    };
    const userId = typedUser?.userId;
    const adminPermissions = typedUser?.adminPermissions ?? [];
    const authPortal = typedUser?.authPortal ?? "standard";

    // SEC-03: Convoy channels require verified active membership in MongoDB convoy_groups
    const convoyCode = extractConvoyChannelCode(channelName);
    if (convoyCode) {
      if (!userId || !this.convoyModel) {
        throw new ForbiddenException(
          "No tienes autorización para unirte a este canal de convoy",
        );
      }
      const isMember = await this.convoyModel.exists({
        code: convoyCode,
        isActive: true,
        "members.userId": userId,
      });
      if (!isMember) {
        throw new ForbiddenException(
          "Debes ser miembro activo del convoy para suscribirte a su canal",
        );
      }
    } else {
      // F-12 / M-12: Channel-level authorization enforcement with strict whitelist, adminPermissions & authPortal
      assertChannelAuthorized(
        channelName,
        betterAuthId,
        userId,
        role,
        adminPermissions,
        authPortal,
      );
    }

    return signChannelAuth(
      key,
      secret,
      connectionId,
      channelName,
      betterAuthId,
      role,
      displayName,
    );
  }

  @Public()
  @Throttle({
    default: { ttl: 60000, limit: 180 },
    short: { ttl: 1000, limit: 30 },
    medium: { ttl: 10000, limit: 80 },
    long: { ttl: 60000, limit: 180 },
  })
  @Post("internal/webhooks/bird/realtime")
  @HttpCode(HttpStatus.OK)
  async handleWebhook(
    @Req() req: Request & { rawBody?: Buffer; id?: string; requestId?: string },
  ): Promise<{ received: boolean; duplicate?: boolean }> {
    const rawBody = req.rawBody;
    if (!rawBody || rawBody.length === 0) {
      this.logger.warn(
        "Bird webhook rejected: rawBody missing for Standard Webhooks verification.",
      );
      throw new ForbiddenException("Invalid webhook signature");
    }

    const event = await this.realtimeService.verifyWebhook(
      rawBody,
      req.headers,
    );

    const headerReqId = req.headers["x-request-id"];
    const correlationId =
      req.id ||
      req.requestId ||
      (typeof headerReqId === "string" && headerReqId.trim()
        ? headerReqId.trim()
        : undefined) ||
      "bird-webhook";

    if (!event) {
      void this.securityAuditService?.recordEvent({
        requestId: correlationId,
        eventType: "BIRD_WEBHOOK_INVALID_SIGNATURE",
        severity: AuditSeverity.WARN,
        clientIp: req.ip || "unknown",
        method: req.method,
        path: req.originalUrl || "/api/internal/webhooks/bird/realtime",
        statusCode: HttpStatus.FORBIDDEN,
        userAgent: req.headers["user-agent"] || null,
      });
      throw new ForbiddenException("Invalid webhook signature");
    }

    const webhookId = this.extractWebhookId(req);
    if (
      webhookId &&
      (await this.claimWebhookDedup(webhookId)) === "duplicate"
    ) {
      this.logger.debug(
        `Bird webhook duplicate skipped (webhook-id=${sanitizeForLog(webhookId)})`,
      );
      return { received: true, duplicate: true };
    }

    try {
      await processBirdWebhookEvent(
        this.logger,
        event,
        this.ticketsService,
        (inboundId: string) =>
          this.realtimeService.fetchInboundEmailBody(inboundId),
      );
    } catch (err: unknown) {
      if (webhookId) {
        await this.releaseWebhookDedup(webhookId);
      }
      this.logger.error(
        `processWebhookEvent failed (type=${sanitizeForLog(event.type ?? "")}): ${sanitizeForLog(err instanceof Error ? err.message : String(err))}`,
      );
      // AUD-09: Return 5xx so Bird retries transient processing failures instead of dropping inbound messages.
      throw new ServiceUnavailableException(
        "Temporary webhook processing failure",
      );
    }

    return { received: true };
  }
}
