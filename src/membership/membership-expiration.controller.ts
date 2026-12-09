import {
  All,
  Controller,
  Post,
  Param,
  Body,
  Headers,
  HttpCode,
  HttpStatus,
  MethodNotAllowedException,
  Req,
  UnauthorizedException,
  BadRequestException,
  UseGuards,
  Logger,
} from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import type { Request } from "express";
import { ConfigService } from "@nestjs/config";
import { createHash, timingSafeEqual } from "node:crypto";
import { IsInt, IsMongoId, IsOptional, Min } from "class-validator";
import type { EnvironmentConfig } from "../config/config.interface";
import { MembershipExpirationService } from "./services/membership-expiration.service";
import { Public } from "../common/decorators";
import { InternalEdgeSecretGuard } from "../common/guards/internal-edge-secret.guard";

const SAFE_WORKFLOW_MEMBERSHIP_ID = /^[a-zA-Z0-9_-]{1,64}$/;

class InternalMembershipWorkflowDto {
  @IsMongoId()
  userId!: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  activatedAt?: number;
}

@Controller("internal")
export class MembershipExpirationController {
  private readonly logger = new Logger(MembershipExpirationController.name);

  constructor(
    private readonly expirationService: MembershipExpirationService,
    private readonly configService: ConfigService<EnvironmentConfig>,
  ) {}

  @Public()
  @Throttle({
    default: { ttl: 60000, limit: 10 },
    short: { ttl: 1000, limit: 2 },
    medium: { ttl: 10000, limit: 4 },
    long: { ttl: 60000, limit: 10 },
  })
  @All("cron/membership-expiration")
  @HttpCode(HttpStatus.OK)
  async runMembershipExpiration(
    @Req() req: Request,
    @Headers("x-cron-secret") headerSecret: string | undefined,
    @Headers("authorization") authorization: string | undefined,
  ) {
    if (req.method !== "GET" && req.method !== "POST") {
      throw new MethodNotAllowedException("Only GET and POST are supported");
    }
    this.assertSecret(headerSecret, authorization);
    const startedAt = Date.now();
    await this.expirationService.handleMembershipExpiration();
    const elapsed = Date.now() - startedAt;
    this.logger.log(`membership-expiration cron completed in ${elapsed}ms`);
    return { ok: true, elapsedMs: elapsed };
  }

  @Public()
  @UseGuards(InternalEdgeSecretGuard)
  @Throttle({
    default: { ttl: 60000, limit: 120 },
    short: { ttl: 1000, limit: 20 },
    medium: { ttl: 10000, limit: 60 },
    long: { ttl: 60000, limit: 120 },
  })
  @Post("membership/:id/activate")
  @HttpCode(HttpStatus.OK)
  async confirmWorkflowActivation(
    @Param("id") membershipId: string,
    @Body() dto: InternalMembershipWorkflowDto,
  ) {
    if (!SAFE_WORKFLOW_MEMBERSHIP_ID.test(membershipId)) {
      throw new BadRequestException("Identificador de membresía inválido");
    }
    return this.expirationService.confirmWorkflowActivationState(
      dto.userId,
      membershipId,
    );
  }

  @Public()
  @UseGuards(InternalEdgeSecretGuard)
  @Throttle({
    default: { ttl: 60000, limit: 120 },
    short: { ttl: 1000, limit: 20 },
    medium: { ttl: 10000, limit: 60 },
    long: { ttl: 60000, limit: 120 },
  })
  @Post("membership/:id/sweep-expiration")
  @HttpCode(HttpStatus.OK)
  async sweepWorkflowExpiration(
    @Param("id") membershipId: string,
    @Body() dto: InternalMembershipWorkflowDto,
  ) {
    if (!SAFE_WORKFLOW_MEMBERSHIP_ID.test(membershipId)) {
      throw new BadRequestException("Identificador de membresía inválido");
    }
    return this.expirationService.sweepSingleMemberExpiration(
      dto.userId,
      membershipId,
    );
  }

  /**
   * Defense-in-depth secret check. Accepts either the dedicated
   * `X-Cron-Secret` header (explicit) or the Vercel-Cron-default
   * `Authorization: Bearer <secret>` header. SHA-256 + timingSafeEqual
   * prevents header-based timing side channels including secret length leakage.
   */
  private assertSecret(
    headerSecret: string | undefined,
    authorization: string | undefined,
  ): void {
    const expected =
      this.configService.get<string>("CRON_SECRET", { infer: true }) ?? "";
    if (!expected) {
      throw new UnauthorizedException("CRON_SECRET not configured");
    }
    const provided =
      headerSecret ??
      (authorization?.startsWith("Bearer ")
        ? authorization.slice("Bearer ".length)
        : undefined) ??
      "";
    if (!provided) {
      this.logger.warn(
        "Unauthorized cron invocation — secret mismatch (or missing).",
      );
      throw new UnauthorizedException("Invalid or missing cron secret");
    }
    const expectedHash = createHash("sha256").update(expected, "utf8").digest();
    const providedHash = createHash("sha256").update(provided, "utf8").digest();
    if (!timingSafeEqual(providedHash, expectedHash)) {
      this.logger.warn(
        "Unauthorized cron invocation — secret mismatch (or missing).",
      );
      throw new UnauthorizedException("Invalid or missing cron secret");
    }
  }
}
