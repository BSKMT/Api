import {
  Controller,
  Post,
  Body,
  Req,
  HttpCode,
  HttpStatus,
  Headers,
  Logger,
  Optional,
  UnauthorizedException,
  UseGuards,
} from "@nestjs/common";
import type { Request } from "express";
import { Throttle } from "@nestjs/throttler";
import { ConfigService } from "@nestjs/config";
import {
  ArrayMaxSize,
  IsArray,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  MaxLength,
  ValidateNested,
} from "class-validator";
import { Type } from "class-transformer";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { AlegraService } from "./alegra.service";
import { Public } from "../common/decorators";
import { InternalEdgeSecretGuard } from "../common/guards/internal-edge-secret.guard";
import { KvCacheService } from "../kv/kv-cache.service";
import { sanitizeForLog } from "../common/utils/log-redact.util";
import type { AlegraWebhookPayload } from "./alegra.interfaces";
import type { EnvironmentConfig } from "../config/config.interface";

type RequestWithRawBody = Request & { rawBody?: Buffer };

const DANGEROUS_JSON_KEYS = new Set(["__proto__", "constructor", "prototype"]);

class AlegraBatchMessageBodyDto {
  @IsString()
  @IsOptional()
  @MaxLength(32)
  source?: string;

  @IsString()
  @MaxLength(65_536)
  rawBody!: string;

  @IsString()
  @IsOptional()
  @MaxLength(256)
  edgeHmac?: string;

  @IsNumber()
  @IsOptional()
  enqueuedAt?: number;
}

class AlegraBatchMessageItemDto {
  @IsString()
  @IsOptional()
  @MaxLength(128)
  id?: string;

  @IsObject()
  @ValidateNested()
  @Type(() => AlegraBatchMessageBodyDto)
  body!: AlegraBatchMessageBodyDto;

  @IsOptional()
  timestamp?: unknown;
}

class AlegraWebhookBatchPayloadDto {
  @IsArray()
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => AlegraBatchMessageItemDto)
  batch!: AlegraBatchMessageItemDto[];
}

function safeParseAlegraJson(rawBody: string): AlegraWebhookPayload | null {
  const parsed: unknown = JSON.parse(rawBody, (key, value: unknown) =>
    DANGEROUS_JSON_KEYS.has(key) ? undefined : value,
  );
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  return parsed as AlegraWebhookPayload;
}

function verifyConstantTimeToken(provided: string, expected: string): boolean {
  if (!provided || !expected) return false;
  const secretHash = createHash("sha256").update(expected).digest();
  const providedHash = createHash("sha256").update(provided).digest();
  return timingSafeEqual(providedHash, secretHash);
}

function verifyAlegraHmacSignature(
  rawBody: Buffer | string | undefined,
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
    @Optional() private readonly kvCache?: KvCacheService,
  ) {}

  private getWebhookDedupKey(rawContent: string): string {
    const digest = createHash("sha256")
      .update(rawContent)
      .digest("hex")
      .slice(0, 32);
    return `alegra:wh:dedup:${digest}`;
  }

  private async isDuplicateWebhookEvent(rawContent: string): Promise<boolean> {
    if (!this.kvCache || !rawContent) return false;
    const key = this.getWebhookDedupKey(rawContent);
    const seen = await this.kvCache.get<boolean>(key, true).catch(() => null);
    if (seen) return true;
    await this.kvCache.set(key, true, 300, true).catch(() => {});
    return false;
  }

  private async releaseWebhookDedup(rawContent: string): Promise<void> {
    if (!this.kvCache || !rawContent) return;
    await this.kvCache
      .delete(this.getWebhookDedupKey(rawContent), true)
      .catch(() => {});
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

    const rawText = req?.rawBody?.toString("utf8") ?? JSON.stringify(body);
    if (await this.isDuplicateWebhookEvent(rawText)) {
      return { received: true, deduplicated: true };
    }

    const safePayload = safeParseAlegraJson(rawText);
    if (safePayload) {
      try {
        await this.alegraService.handleWebhook(safePayload);
      } catch (err) {
        await this.releaseWebhookDedup(rawText);
        throw err;
      }
    }

    return { received: true };
  }

  private async processWebhookBatchMessage(
    msg: AlegraBatchMessageItemDto,
    configuredSecret: string,
  ): Promise<string | null> {
    const msgId = typeof msg?.id === "string" ? msg.id : "";
    const rawBody = msg?.body?.rawBody ?? "";
    if (!rawBody) return null;

    // Defense-in-depth: re-verify HMAC bound to ALEGRA_WEBHOOK_SECRET so INTERNAL_EDGE_SECRET
    // alone cannot forge Alegra billing/inventory webhooks.
    if (
      !verifyAlegraHmacSignature(rawBody, msg?.body?.edgeHmac, configuredSecret)
    ) {
      this.logger.warn(
        `Edge Alegra webhook batch item failed HMAC re-verification id=${sanitizeForLog(msgId)}`,
      );
      return null;
    }

    let parsed: AlegraWebhookPayload | null;
    try {
      parsed = safeParseAlegraJson(rawBody);
    } catch {
      this.logger.warn(
        `Edge Alegra webhook batch item malformed JSON id=${sanitizeForLog(msgId)} — acknowledging to avoid poison pill`,
      );
      return null;
    }

    if (!parsed?.subject) return null;
    if (await this.isDuplicateWebhookEvent(rawBody)) {
      return null;
    }

    try {
      await this.alegraService.handleWebhook(parsed, { rethrowOnError: true });
      return null;
    } catch (err: unknown) {
      await this.releaseWebhookDedup(rawBody);
      this.logger.warn(
        `Edge Alegra webhook batch item failed id=${sanitizeForLog(msgId)}: ${sanitizeForLog(err instanceof Error ? err.message : String(err))}`,
      );
      return msgId || null;
    }
  }

  /**
   * POST /api/alegra/webhook/batch — Entrega en lote desde Cloudflare Edge Queue
   * (`bskmt-webhooks-queue` con `source: "alegra"`), protegido por `x-edge-secret`
   * más re-verificación HMAC ligada a `ALEGRA_WEBHOOK_SECRET`.
   */
  @Public()
  @UseGuards(InternalEdgeSecretGuard)
  @Throttle({
    default: { ttl: 60000, limit: 120 },
    short: { ttl: 1000, limit: 20 },
    medium: { ttl: 10000, limit: 60 },
    long: { ttl: 60000, limit: 120 },
  })
  @Post("webhook/batch")
  @HttpCode(HttpStatus.OK)
  async handleWebhookBatch(@Body() payload: AlegraWebhookBatchPayloadDto) {
    const configuredSecret = this.configService
      .get<string>("ALEGRA_WEBHOOK_SECRET", { infer: true })
      ?.trim();
    if (!configuredSecret) {
      this.logger.error(
        "ALEGRA_WEBHOOK_SECRET no está configurado — rechazando lote Edge de Alegra.",
      );
      throw new UnauthorizedException("Alegra webhook secret not configured");
    }

    const messages = Array.isArray(payload?.batch) ? payload.batch : [];

    // Process sequentially to avoid concurrent full reconciliations and Alegra 429 bursts.
    const failedIds = await messages.reduce<Promise<string[]>>(
      (chain, msg) =>
        chain.then(async (acc) => {
          const failedId = await this.processWebhookBatchMessage(
            msg,
            configuredSecret,
          );
          if (failedId) {
            acc.push(failedId);
          }
          return acc;
        }),
      Promise.resolve([]),
    );

    return { received: true, processed: messages.length, failedIds };
  }
}
