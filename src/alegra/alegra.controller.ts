import {
  Controller,
  Post,
  Body,
  Req,
  HttpCode,
  HttpStatus,
  Headers,
  Logger,
  UnauthorizedException,
  UseGuards,
} from "@nestjs/common";
import type { Request } from "express";
import { Throttle } from "@nestjs/throttler";
import { ConfigService } from "@nestjs/config";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { AlegraService } from "./alegra.service";
import { Public } from "../common/decorators";
import { InternalEdgeSecretGuard } from "../common/guards/internal-edge-secret.guard";
import type { AlegraWebhookPayload } from "./alegra.interfaces";
import type { EnvironmentConfig } from "../config/config.interface";

type RequestWithRawBody = Request & { rawBody?: Buffer };

function verifyConstantTimeToken(provided: string, expected: string): boolean {
  if (!provided || !expected) return false;
  const secretHash = createHash("sha256").update(expected).digest();
  const providedHash = createHash("sha256").update(provided).digest();
  return timingSafeEqual(providedHash, secretHash);
}

function verifyAlegraHmacSignature(
  rawBody: Buffer | undefined,
  signatureHeader: string | undefined,
  secret: string,
): boolean {
  if (!rawBody || rawBody.length === 0 || !signatureHeader || !secret) {
    return false;
  }
  const cleanSig = signatureHeader.trim().replace(/^sha256=/i, "");
  if (!cleanSig) return false;

  const expectedHex = createHmac("sha256", secret)
    .update(rawBody)
    .digest("hex");
  const expectedBase64 = createHmac("sha256", secret)
    .update(rawBody)
    .digest("base64");

  return (
    verifyConstantTimeToken(
      cleanSig.toLowerCase(),
      expectedHex.toLowerCase(),
    ) || verifyConstantTimeToken(cleanSig, expectedBase64)
  );
}

/**
 * AlegraController — Expone los endpoints de webhook para recibir
 * notificaciones de eventos de Alegra (facturas, POS, contactos, ítems,
 * ajustes de inventario y transferencias entre bodegas).
 */
@Controller("alegra")
export class AlegraController {
  private readonly logger = new Logger(AlegraController.name);

  constructor(
    private readonly alegraService: AlegraService,
    private readonly configService: ConfigService<EnvironmentConfig>,
  ) {}

  @Public()
  @Throttle({ default: { ttl: 60000, limit: 60 } })
  @Post("webhook")
  @HttpCode(HttpStatus.OK)
  async handleWebhook(
    @Body() body: unknown,
    @Headers("x-webhook-token") headerToken?: string,
    @Headers("authorization") authHeader?: string,
    @Headers("x-alegra-signature") alegraSignature?: string,
    @Req() req?: RequestWithRawBody,
  ) {
    const configuredSecret = this.configService
      .get<string>("ALEGRA_WEBHOOK_SECRET", { infer: true })
      ?.trim();
    if (!configuredSecret) {
      this.logger.error(
        "ALEGRA_WEBHOOK_SECRET no está configurado en el entorno — rechazando webhook de facturación.",
      );
      throw new UnauthorizedException("Invalid webhook secret token");
    }

    // L-02: Require webhook secret via headers only (never URL query string).
    const bearer = authHeader?.startsWith("Bearer ")
      ? authHeader.slice("Bearer ".length).trim()
      : undefined;
    const provided = (headerToken?.trim() || bearer || "").trim();
    const tokenOk = verifyConstantTimeToken(provided, configuredSecret);
    const hmacOk =
      !tokenOk &&
      verifyAlegraHmacSignature(
        req?.rawBody,
        alegraSignature,
        configuredSecret,
      );

    if (!tokenOk && !hmacOk) {
      this.logger.warn(
        "Alegra webhook rejected: invalid or missing secret token",
      );
      throw new UnauthorizedException("Invalid webhook secret token");
    }

    if (
      !body ||
      typeof body !== "object" ||
      Array.isArray(body) ||
      Object.keys(body).length === 0
    ) {
      this.logger.log("Alegra webhook connectivity check received");
      return { received: true };
    }

    await this.alegraService.handleWebhook(body as AlegraWebhookPayload);

    return { received: true };
  }

  private parseWebhookBatchPayload(body?: {
    rawBody?: string;
    payload?: AlegraWebhookPayload;
  }): AlegraWebhookPayload | null {
    if (body?.payload) {
      return body.payload;
    }
    if (typeof body?.rawBody === "string") {
      return JSON.parse(body.rawBody) as AlegraWebhookPayload;
    }
    return null;
  }

  private async processWebhookBatchMessage(msg?: {
    id?: string;
    body?: { rawBody?: string; payload?: AlegraWebhookPayload };
  }): Promise<string | null> {
    const msgId = typeof msg?.id === "string" ? msg.id : "";
    try {
      const parsed = this.parseWebhookBatchPayload(msg?.body);
      if (parsed && typeof parsed === "object" && parsed.subject) {
        await this.alegraService.handleWebhook(parsed);
      }
      return null;
    } catch (err: unknown) {
      this.logger.warn(
        `Edge Alegra webhook batch item failed id=${msgId}: ${err instanceof Error ? err.message : String(err)}`,
      );
      return msgId || null;
    }
  }

  /**
   * POST /api/alegra/webhook/batch — Entrega en lote desde Cloudflare Edge Queue
   * (`bskmt-webhooks-queue` con `source: "alegra"`), protegido por `x-edge-secret`.
   */
  @Public()
  @UseGuards(InternalEdgeSecretGuard)
  @Post("webhook/batch")
  @HttpCode(HttpStatus.OK)
  async handleWebhookBatch(
    @Body()
    payload: {
      batch?: Array<{
        id?: string;
        body?: { rawBody?: string; payload?: AlegraWebhookPayload };
      }>;
    },
  ) {
    const messages = Array.isArray(payload?.batch) ? payload.batch : [];
    const results = await Promise.all(
      messages.map((msg) => this.processWebhookBatchMessage(msg)),
    );
    const failedIds = results.filter((id): id is string => id !== null);

    return { received: true, processed: messages.length, failedIds };
  }
}
