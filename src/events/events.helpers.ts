import { UnauthorizedException, Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { createHash, timingSafeEqual } from "node:crypto";
import type { EnvironmentConfig } from "../config/config.interface";

export function clampPaginationLimit(
  limit?: string,
  defaultVal = 6,
  max = 100,
): number {
  const raw = limit ? Number.parseInt(limit, 10) : defaultVal;
  return Math.min(Math.max(Number.isFinite(raw) ? raw : defaultVal, 1), max);
}

export function assertCronSecret(
  configService: ConfigService<EnvironmentConfig>,
  logger: Logger,
  headerSecret: string | undefined,
  authorization: string | undefined,
): void {
  const expected = (
    configService.get<string>("CRON_SECRET", { infer: true }) ?? ""
  ).trim();
  if (!expected) {
    throw new UnauthorizedException("CRON_SECRET not configured");
  }
  const bearer = authorization?.startsWith("Bearer ")
    ? authorization.slice("Bearer ".length).trim()
    : "";
  const provided = (headerSecret?.trim() || bearer).trim();
  if (!provided) {
    logger.warn("Unauthorized cron invocation — secret mismatch (or missing).");
    throw new UnauthorizedException("Invalid or missing cron secret");
  }
  const expectedHash = createHash("sha256").update(expected, "utf8").digest();
  const providedHash = createHash("sha256").update(provided, "utf8").digest();
  if (!timingSafeEqual(providedHash, expectedHash)) {
    logger.warn("Unauthorized cron invocation — secret mismatch (or missing).");
    throw new UnauthorizedException("Invalid or missing cron secret");
  }
}
