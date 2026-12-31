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
  Query,
  Logger,
  Optional,
} from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import type { Request } from "express";
import { PaymentsService } from "./payments.service";
import { CreatePaymentDto } from "./dto/create-payment.dto";
import { SubmitCompanionDto } from "./dto/submit-companion.dto";
import { WebhookBatchPayloadDto } from "./dto/webhook-batch.dto";
import { SessionGuard } from "../auth/session.guard";
import { IdentityVerifiedGuard } from "../common/guards/identity-verified.guard";
import { InternalEdgeSecretGuard } from "../common/guards/internal-edge-secret.guard";
import { Public } from "../common/decorators";
import { ensureString } from "../common/utils/sanitize-query.util";
import { SecurityAuditService } from "../common/audit/security-audit.service";
import { ConfigService } from "@nestjs/config";
import type { EnvironmentConfig } from "../config/config.interface";
import {
  assertPaymentCronOrEdgeSecret,
  assertPaymentEdgeBatchSecret,
} from "./payments-controller-auth.helper";

interface AuthenticatedRequest extends Request {
  user: { userId: string };
}

@Controller("payments")
export class PaymentsController {
  private readonly logger = new Logger(PaymentsController.name);

  constructor(
    private readonly paymentsService: PaymentsService,
    private readonly configService: ConfigService<EnvironmentConfig>,
    @Optional() private readonly auditService?: SecurityAuditService,
  ) {}

  @UseGuards(SessionGuard, IdentityVerifiedGuard)
  @Throttle({ default: { ttl: 60000, limit: 20 } })
  @Post("create")
  @HttpCode(HttpStatus.CREATED)
  async createPayment(
    @Req() req: AuthenticatedRequest,
    @Body() dto: CreatePaymentDto,
  ) {
    const { userId } = req.user;
    return this.paymentsService.createPayment(userId, dto);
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

    await this.paymentsService.handleWebhook(rawBody, signature);

    return { received: true };
  }

  /**
   * Endpoint de ingesta por lotes invocado de forma segura por el consumidor de
   * Cloudflare Queues (bskmt-webhooks-queue).
   */
  @Public()
  @Throttle({
    default: { ttl: 60000, limit: 240 },
    short: { ttl: 1000, limit: 30 },
    medium: { ttl: 10000, limit: 120 },
    long: { ttl: 60000, limit: 240 },
  })
  @Post("webhook/batch")
  @UseGuards(InternalEdgeSecretGuard)
  @HttpCode(HttpStatus.OK)
  async handleWebhookBatch(
    @Headers("x-edge-secret") edgeSecret: string | undefined,
    @Body() payload: WebhookBatchPayloadDto,
  ) {
    assertPaymentEdgeBatchSecret(this.configService, edgeSecret);

    if (!payload?.batch || !Array.isArray(payload.batch)) {
      throw new BadRequestException("Invalid batch format");
    }

    const result = await this.paymentsService.handleWebhookBatch(payload.batch);
    return { received: true, ...result };
  }

  @UseGuards(SessionGuard)
  @Get("status/:reference")
  async getTransactionStatus(
    @Req() req: AuthenticatedRequest,
    @Param("reference") reference: string,
  ): Promise<Record<string, unknown>> {
    const { userId } = req.user;
    return this.paymentsService.getTransactionStatus(userId, reference);
  }

  @UseGuards(SessionGuard)
  @Post("companion/:reference")
  @HttpCode(HttpStatus.OK)
  async submitCompanionData(
    @Req() req: AuthenticatedRequest,
    @Param("reference") reference: string,
    @Body() dto: SubmitCompanionDto,
  ) {
    const { userId } = req.user;
    return this.paymentsService.submitCompanionData(userId, reference, dto);
  }

  @UseGuards(SessionGuard)
  @Get("my-transactions")
  async getMyTransactions(@Req() req: AuthenticatedRequest) {
    const { userId } = req.user;
    return this.paymentsService.getTransactionsByUser(userId);
  }

  @UseGuards(SessionGuard)
  @Post("cancel/:reference")
  @HttpCode(HttpStatus.OK)
  async cancelTransaction(
    @Req() req: AuthenticatedRequest,
    @Param("reference") reference: string,
  ) {
    const { userId } = req.user;
    return this.paymentsService.cancelPendingTransaction(userId, reference);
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
    const safeReference = ensureString(reference);
    if (!safeReference) {
      throw new BadRequestException("Referencia de transacción inválida");
    }
    return this.paymentsService.retryInvoice(userId, safeReference);
  }

  @UseGuards(SessionGuard)
  @Throttle({ default: { ttl: 60000, limit: 20 } })
  @Get("invoice/:reference/pdf")
  async getInvoicePdf(
    @Req() req: AuthenticatedRequest,
    @Param("reference") reference: string,
    @Query("purpose") purpose?: string,
  ) {
    const { userId } = req.user;
    return this.paymentsService.getInvoicePdfUrl(
      userId,
      reference,
      ensureString(purpose),
    );
  }

  @UseGuards(SessionGuard)
  @Get("pending-check")
  async checkPending(
    @Req() req: AuthenticatedRequest,
    @Query("purpose") purpose: string,
    @Query("eventSlug") eventSlug?: string,
  ) {
    const { userId } = req.user;
    const safePurpose = ensureString(purpose);
    if (!safePurpose) {
      throw new BadRequestException("Parámetro purpose inválido");
    }
    return this.paymentsService.checkPendingForPurpose(
      userId,
      safePurpose,
      ensureString(eventSlug),
    );
  }

  @Public()
  @Throttle({
    default: { ttl: 60000, limit: 10 },
    short: { ttl: 1000, limit: 2 },
    medium: { ttl: 10000, limit: 4 },
    long: { ttl: 60000, limit: 10 },
  })
  @All("internal/cron/reconcile-invoicing")
  @HttpCode(HttpStatus.OK)
  async reconcilePaymentsAndInvoicing(
    @Req() req: Request,
    @Headers("x-cron-secret") cronHeader?: string,
    @Headers("x-edge-secret") edgeHeader?: string,
    @Headers("authorization") authorization?: string,
  ) {
    if (req.method !== "GET" && req.method !== "POST") {
      throw new MethodNotAllowedException("Only GET and POST are supported");
    }
    assertPaymentCronOrEdgeSecret({
      configService: this.configService,
      logger: this.logger,
      auditService: this.auditService,
      req,
      cronHeader,
      authorization,
      edgeHeader,
    });
    const startedAt = Date.now();
    const result = await this.paymentsService.reconcilePaymentsAndInvoicing();
    return { ok: true, ...result, elapsedMs: Date.now() - startedAt };
  }
}
