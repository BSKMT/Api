import {
  Controller,
  Post,
  Headers,
  Body,
  HttpCode,
  HttpStatus,
  UnauthorizedException,
  UseGuards,
  Logger,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Throttle } from "@nestjs/throttler";
import { createHash, timingSafeEqual } from "node:crypto";
import {
  ArrayMaxSize,
  IsArray,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from "class-validator";
import { Type } from "class-transformer";
import { Public } from "../decorators";
import { InternalEdgeSecretGuard } from "../guards/internal-edge-secret.guard";
import { SecurityAuditService, AuditSeverity } from "./security-audit.service";
import { sanitizeQuery } from "../utils/sanitize-query.util";
import { sanitizeForLog } from "../utils/log-redact.util";
import type { EnvironmentConfig } from "../../config/config.interface";

const MAX_METADATA_JSON_BYTES = 4096;

function sanitizeBatchMetadata(
  raw?: Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const cleaned = sanitizeQuery(raw);
  try {
    const serialized = JSON.stringify(cleaned);
    if (Buffer.byteLength(serialized, "utf8") > MAX_METADATA_JSON_BYTES) {
      return { truncated: true };
    }
    return cleaned;
  } catch {
    return undefined;
  }
}

class IngestEventDto {
  @IsOptional()
  @IsString()
  @MaxLength(128)
  requestId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  type?: string;

  @IsOptional()
  @IsString()
  @MaxLength(128)
  action?: string;

  @IsOptional()
  @IsString()
  @MaxLength(128)
  eventType?: string;

  @IsOptional()
  @IsString()
  @MaxLength(32)
  severity?: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  clientIp?: string;

  @IsOptional()
  @IsString()
  @MaxLength(16)
  method?: string;

  @IsOptional()
  @IsString()
  @MaxLength(256)
  path?: string;

  @IsOptional()
  @IsInt()
  @Min(100)
  @Max(599)
  statusCode?: number;

  @IsOptional()
  @IsString()
  @MaxLength(128)
  userId?: string | null;

  @IsOptional()
  @IsInt()
  @Min(0)
  enqueuedAt?: number;

  @IsOptional()
  @IsObject()
  metadata?: Record<string, unknown>;
}

class IngestPayloadDto {
  @IsArray()
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => IngestEventDto)
  events!: IngestEventDto[];
}

function isConstantTimeEqual(a: string, b: string): boolean {
  const hashA = createHash("sha256").update(a, "utf8").digest();
  const hashB = createHash("sha256").update(b, "utf8").digest();
  return timingSafeEqual(hashA, hashB);
}

function parseAuditSeverity(val?: string): AuditSeverity {
  if (val === "CRITICAL") return AuditSeverity.CRITICAL;
  if (val === "ERROR") return AuditSeverity.ERROR;
  if (val === "WARN") return AuditSeverity.WARN;
  return AuditSeverity.INFO;
}

@Controller("internal")
export class BatchIngestController {
  private readonly logger = new Logger(BatchIngestController.name);

  constructor(
    private readonly auditService: SecurityAuditService,
    private readonly configService: ConfigService<EnvironmentConfig>,
  ) {}

  @Public()
  @UseGuards(InternalEdgeSecretGuard)
  @Throttle({
    default: { ttl: 60000, limit: 120 },
    short: { ttl: 1000, limit: 20 },
    medium: { ttl: 10000, limit: 60 },
    long: { ttl: 60000, limit: 120 },
  })
  @Post("batch-ingest")
  @HttpCode(HttpStatus.OK)
  async handleBatchIngest(
    @Headers("x-edge-secret") edgeSecret: string | undefined,
    @Body() payload: IngestPayloadDto,
  ) {
    const expectedSecret = this.configService
      .get<string>("INTERNAL_EDGE_SECRET", { infer: true })
      ?.trim();

    if (
      !expectedSecret ||
      !edgeSecret ||
      !isConstantTimeEqual(edgeSecret.trim(), expectedSecret)
    ) {
      throw new UnauthorizedException("Unauthorized edge request");
    }

    const auditEvents = payload.events.filter(
      (evt) => evt.type === "SECURITY_AUDIT" || evt.type === "AUDIT_LOG",
    );

    const results = await Promise.allSettled(
      auditEvents.map(async (evt) => {
        const record = await this.auditService.recordEvent({
          requestId: sanitizeForLog(evt.requestId || `edge-${Date.now()}`),
          eventType: sanitizeForLog(
            evt.action || evt.eventType || "EDGE_EVENT",
          ),
          severity: parseAuditSeverity(evt.severity),
          clientIp: sanitizeForLog(evt.clientIp || "edge"),
          method: sanitizeForLog(evt.method || "QUEUE"),
          path: sanitizeForLog((evt.path || "/edge-queue").split("?")[0]),
          statusCode: typeof evt.statusCode === "number" ? evt.statusCode : 200,
          userId:
            typeof evt.userId === "string" ? sanitizeForLog(evt.userId) : null,
          details: sanitizeBatchMetadata(evt.metadata),
        });
        return record !== null;
      }),
    );

    let ingested = 0;
    for (const res of results) {
      if (res.status === "fulfilled" && res.value) {
        ingested++;
      } else if (res.status === "rejected") {
        this.logger.warn(
          `Failed to record batched event: ${res.reason instanceof Error ? res.reason.message : String(res.reason)}`,
        );
      }
    }

    return { received: true, count: payload.events.length, ingested };
  }
}
