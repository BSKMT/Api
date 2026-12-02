import {
  Controller,
  Get,
  Post,
  Param,
  Body,
  Headers,
  HttpCode,
  HttpStatus,
  UnauthorizedException,
  BadRequestException,
  UseGuards,
  Logger,
} from "@nestjs/common";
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
  @Get("cron/membership-expiration")
  @Post("cron/membership-expiration")
  @HttpCode(HttpStatus.OK)
  async runMembershipExpiration(
    @Headers("x-cron-secret") headerSecret: string | undefined,
    @Headers("authorization") authorization: string | undefined,
  ) {
    this.assertSecret(headerSecret, authorization);
    const startedAt = Date.now();
    await this.expirationService.handleMembershipExpiration();
    const elapsed = Date.now() - startedAt;
    this.logger.log(`membership-expiration cron completed in ${elapsed}ms`);
    return { ok: true, elapsedMs: elapsed };
  }

  @Public()
  @UseGuards(InternalEdgeSecretGuard)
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
