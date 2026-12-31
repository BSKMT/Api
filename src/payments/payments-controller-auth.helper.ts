import { HttpStatus, Logger, UnauthorizedException } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import type { Request } from "express";
import type { EnvironmentConfig } from "../config/config.interface";
import {
  AuditSeverity,
  SecurityAuditService,
} from "../common/audit/security-audit.service";
import { sanitizeForLog } from "../common/utils/log-redact.util";

function constantTimeSecretMatches(candidate: string, target: string): boolean {
  if (!candidate || !target) return false;
  const a = createHash("sha256").update(candidate, "utf8").digest();
  const b = createHash("sha256").update(target, "utf8").digest();
  return timingSafeEqual(a, b);
}

export function assertPaymentEdgeBatchSecret(
  configService: ConfigService<EnvironmentConfig>,
  edgeSecret: string | undefined,
): void {
  const expectedSecret =
    configService
      .get<string>("INTERNAL_EDGE_SECRET", { infer: true })
      ?.trim() ?? "";
  const providedSecret = edgeSecret?.trim() ?? "";

  if (!constantTimeSecretMatches(providedSecret, expectedSecret)) {
    throw new UnauthorizedException("Unauthorized edge webhook batch delivery");
  }
}

export function assertPaymentCronOrEdgeSecret(params: {
  configService: ConfigService<EnvironmentConfig>;
  logger: Logger;
  auditService?: SecurityAuditService;
  req: Request;
  cronHeader: string | undefined;
  authorization: string | undefined;
  edgeHeader: string | undefined;
}): void {
  const {
    configService,
    logger,
    auditService,
    req,
    cronHeader,
    authorization,
    edgeHeader,
  } = params;
  const expectedCron =
    configService.get<string>("CRON_SECRET", { infer: true })?.trim() ?? "";
  const expectedEdge =
    configService
      .get<string>("INTERNAL_EDGE_SECRET", { infer: true })
      ?.trim() ?? "";

  const bearer = authorization?.startsWith("Bearer ")
    ? authorization.slice("Bearer ".length).trim()
    : "";
  const providedCron = (cronHeader?.trim() || bearer).trim();
  const providedEdge = edgeHeader?.trim() ?? "";

  if (
    !constantTimeSecretMatches(providedCron, expectedCron) &&
    !constantTimeSecretMatches(providedEdge, expectedEdge)
  ) {
    const clientIp = sanitizeForLog(
      (typeof req.headers["cf-connecting-ip"] === "string"
        ? req.headers["cf-connecting-ip"]
        : req.ip) ?? "unknown",
    );
    logger.warn(
      `Unauthorized cron reconcile attempt from ip=${clientIp} method=${sanitizeForLog(req.method)}`,
    );
    auditService
      ?.recordEvent({
        requestId: randomUUID(),
        eventType: "UNAUTHORIZED_CRON_ACCESS",
        severity: AuditSeverity.WARN,
        clientIp,
        method: req.method,
        path: "/api/payments/internal/cron/reconcile-invoicing",
        statusCode: HttpStatus.UNAUTHORIZED,
        details: {
          hasCronHeader: Boolean(providedCron),
          hasEdgeHeader: Boolean(providedEdge),
        },
      })
      .catch(() => {});
    throw new UnauthorizedException("Invalid or missing cron/edge secret");
  }
}
