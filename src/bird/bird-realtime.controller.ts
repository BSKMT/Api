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
import {
  BirdWebhookDedupStore,
  extractWebhookId,
  extractWebhookCorrelationId,
} from "./bird-webhook-dedup.helper";

export { AuthMemberDto, AuthChannelDto };

@Controller()
@UseGuards(SessionGuard)
export class BirdRealtimeController {
  private readonly logger = new Logger(BirdRealtimeController.name);
  private readonly webhookDedup: BirdWebhookDedupStore;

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
  ) {
    this.webhookDedup = new BirdWebhookDedupStore(this.logger, this.kvCache);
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

    const correlationId = extractWebhookCorrelationId(req);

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

    const webhookId = extractWebhookId(req);
    if (
      webhookId &&
      (await this.webhookDedup.claim(webhookId)) === "duplicate"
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
        await this.webhookDedup.release(webhookId);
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
