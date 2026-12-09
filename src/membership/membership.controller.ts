import {
  All,
  Controller,
  Post,
  Get,
  Body,
  Param,
  Req,
  UseGuards,
  HttpCode,
  HttpStatus,
  Headers,
  BadRequestException,
  MethodNotAllowedException,
  UnauthorizedException,
  Logger,
} from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import { ConfigService } from "@nestjs/config";
import { createHash, timingSafeEqual } from "node:crypto";
import type { Request } from "express";
import { SessionGuard } from "../auth/session.guard";
import { MembershipService } from "./membership.service";
import { CreateMembershipPaymentDto } from "./dto/create-membership-payment.dto";
import { CreditChoiceDto } from "./dto/credit-choice.dto";
import { UseCreditDto } from "./dto/use-credit.dto";
import { Public } from "../common/decorators";
import { IdentityVerifiedGuard } from "../common/guards";
import type { EnvironmentConfig } from "../config/config.interface";

interface AuthenticatedRequest extends Request {
  user: { userId: string };
}

@Controller("membership")
export class MembershipController {
  private readonly logger = new Logger(MembershipController.name);

  constructor(
    private readonly membershipService: MembershipService,
    private readonly configService: ConfigService<EnvironmentConfig>,
  ) {}

  /**
   * A-KYC: identity verification is a hard prerequisite for any
   * monetary transaction (OWASP A01 — server-side enforcement).
   */
  @UseGuards(SessionGuard, IdentityVerifiedGuard)
  @Throttle({ default: { ttl: 60000, limit: 15 } })
  @Post("purchase")
  @HttpCode(HttpStatus.CREATED)
  async createPayment(
    @Req() req: AuthenticatedRequest,
    @Body() dto: CreateMembershipPaymentDto,
  ) {
    const { userId } = req.user;
    return this.membershipService.createMembershipPayment(userId, dto);
  }

  @Public()
  @Throttle({
    default: { ttl: 60000, limit: 120 },
    short: { ttl: 1000, limit: 20 },
    medium: { ttl: 10000, limit: 60 },
    long: { ttl: 60000, limit: 120 },
  })
  @Post("webhook")
  @HttpCode(HttpStatus.OK)
  async handleWebhook(
    @Req() req: Request,
    @Headers("x-bold-signature") signature: string,
  ) {
    if (!signature) {
      throw new BadRequestException("Missing signature header");
    }

    const rawBody = (req as Request & { rawBody?: Buffer }).rawBody;
    if (!rawBody || !Buffer.isBuffer(rawBody)) {
      throw new BadRequestException("Invalid request body");
    }

    await this.membershipService.handleWebhook(rawBody, signature);
    return { received: true };
  }

  @UseGuards(SessionGuard)
  @Get("status")
  async getStatus(@Req() req: AuthenticatedRequest) {
    const { userId } = req.user;
    return this.membershipService.getMembershipStatus(userId);
  }

  @UseGuards(SessionGuard)
  @Get("payment/:reference")
  async getPayment(
    @Req() req: AuthenticatedRequest,
    @Param("reference") reference: string,
  ): Promise<Record<string, unknown>> {
    const { userId } = req.user;
    return this.membershipService.getMembershipPayment(userId, reference);
  }

  @UseGuards(SessionGuard)
  @Post("cancel/:reference")
  @HttpCode(HttpStatus.OK)
  async cancelTransaction(
    @Req() req: AuthenticatedRequest,
    @Param("reference") reference: string,
  ) {
    const { userId } = req.user;
    return this.membershipService.cancelPendingMembershipTransaction(
      userId,
      reference,
    );
  }

  @UseGuards(SessionGuard)
  @Throttle({ default: { ttl: 60000, limit: 5 } })
  @Post("retry-invoice/:reference")
  @HttpCode(HttpStatus.OK)
  async retryInvoice(
    @Req() req: AuthenticatedRequest,
    @Param("reference") reference: string,
  ) {
    const { userId } = req.user;
    return this.membershipService.retryMembershipInvoice(userId, reference);
  }

  @UseGuards(SessionGuard)
  @Get("credit")
  async getCreditBalance(@Req() req: AuthenticatedRequest) {
    const { userId } = req.user;
    return this.membershipService.getCreditBalance(userId);
  }

  @UseGuards(SessionGuard)
  @Post("credit/choose")
  @HttpCode(HttpStatus.OK)
  async chooseCreditOption(
    @Req() req: AuthenticatedRequest,
    @Body() dto: CreditChoiceDto,
  ) {
    const { userId } = req.user;
    return this.membershipService.chooseCreditOption(userId, dto);
  }

  @UseGuards(SessionGuard)
  @Post("credit/use")
  @HttpCode(HttpStatus.OK)
  async useCredit(@Req() req: AuthenticatedRequest, @Body() dto: UseCreditDto) {
    const { userId } = req.user;
    return this.membershipService.useCredit(userId, dto);
  }

  @UseGuards(SessionGuard)
  @Post("credit/refund")
  @HttpCode(HttpStatus.OK)
  async requestRefund(@Req() req: AuthenticatedRequest) {
    const { userId } = req.user;
    return this.membershipService.requestRefund(userId);
  }

  /**
   * Sweeps abandoned PENDING membership transactions.
   */
  @Public()
  @Throttle({
    default: { ttl: 60000, limit: 10 },
    short: { ttl: 1000, limit: 2 },
    medium: { ttl: 10000, limit: 4 },
    long: { ttl: 60000, limit: 10 },
  })
  @All("internal/cron/sweep-pending")
  @HttpCode(HttpStatus.OK)
  async sweepPending(
    @Req() req: Request,
    @Headers("x-cron-secret") headerSecret: string | undefined,
    @Headers("authorization") authorization: string | undefined,
  ) {
    if (req.method !== "GET" && req.method !== "POST") {
      throw new MethodNotAllowedException("Only GET and POST are supported");
    }
    this.assertCronSecret(headerSecret, authorization);
    const startedAt = Date.now();
    const result = await this.membershipService.sweepAbandonedPayments();
    const elapsed = Date.now() - startedAt;
    this.logger.log(
      `sweep-pending cron completed in ${elapsed}ms — ${result.swept} swept`,
    );
    return { ok: true, ...result, elapsedMs: elapsed };
  }

  /**
   * Constant-time comparison for cron secret.
   */
  private assertCronSecret(
    headerSecret: string | undefined,
    authorization: string | undefined,
  ): void {
    const expected = (
      this.configService.get<string>("CRON_SECRET", { infer: true }) ?? ""
    ).trim();
    if (!expected) {
      throw new UnauthorizedException("CRON_SECRET not configured");
    }
    const bearer = authorization?.startsWith("Bearer ")
      ? authorization.slice("Bearer ".length).trim()
      : "";
    const provided = (headerSecret?.trim() || bearer).trim();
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
