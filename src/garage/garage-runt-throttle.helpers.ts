import {
  HttpException,
  HttpStatus,
  Logger,
  NotFoundException,
} from "@nestjs/common";
import type { Model } from "mongoose";
import type { GarageMotorcycleDocument } from "./schemas/garage-motorcycle.schema";
import type { KvCacheService } from "../kv/kv-cache.service";
import {
  AuditSeverity,
  type SecurityAuditService,
} from "../common/audit/security-audit.service";
import { sanitizeForLog } from "../common/utils/log-redact.util";
import {
  evaluateFullVerifikCooldown,
  evaluateSimitCooldown,
} from "./verifik-cooldown.helpers";
import type { RuntUpstreamErrorReporter } from "./garage-runt-document.helpers";

const RUNT_WINDOW_MS = 10 * 60 * 1000;
const RUNT_MAX_ATTEMPTS = 3;
const FULL_COOLDOWN_KV_TTL_SEC = 30 * 24 * 60 * 60;
const SIMIT_COOLDOWN_KV_TTL_SEC = 15 * 24 * 60 * 60;

export interface GarageRuntThrottleState {
  readonly runtLocalAttempts: Map<string, number[]>;
  readonly runtInFlight: Set<string>;
}

export function createRuntThrottleState(): GarageRuntThrottleState {
  return {
    runtLocalAttempts: new Map<string, number[]>(),
    runtInFlight: new Set<string>(),
  };
}

export interface RuntThrottleDeps {
  kvCache: KvCacheService;
  logger: Logger;
  securityAuditService?: SecurityAuditService;
  state: GarageRuntThrottleState;
}

export async function enforceRuntUserThrottle(
  deps: RuntThrottleDeps,
  userId: string,
): Promise<void> {
  const now = Date.now();
  const cutoff = now - RUNT_WINDOW_MS;
  let timestamps = (deps.state.runtLocalAttempts.get(userId) ?? []).filter(
    (t) => t > cutoff,
  );

  if (deps.kvCache?.isAvailable()) {
    try {
      const cached = await deps.kvCache.get<number[]>(
        `throttle:runt:${userId}`,
        true,
      );
      if (Array.isArray(cached)) {
        const merged = new Set<number>([
          ...timestamps,
          ...cached.filter((t) => typeof t === "number" && t > cutoff),
        ]);
        timestamps = Array.from(merged);
      }
    } catch {
      // Fallback local
    }
  }

  if (timestamps.length >= RUNT_MAX_ATTEMPTS) {
    deps.logger.warn(
      `RUNT verification throttle: user ${userId} exceeded ${RUNT_MAX_ATTEMPTS} attempts in 10 min`,
    );
    throw new HttpException(
      "Has superado el límite de consultas RUNT. Espera 10 minutos e intenta de nuevo.",
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }
}

export async function recordRuntUserAttempt(
  deps: RuntThrottleDeps,
  userId: string,
): Promise<void> {
  const now = Date.now();
  const cutoff = now - RUNT_WINDOW_MS;
  let timestamps = (deps.state.runtLocalAttempts.get(userId) ?? []).filter(
    (t) => t > cutoff,
  );

  if (deps.kvCache?.isAvailable()) {
    try {
      const cached = await deps.kvCache.get<number[]>(
        `throttle:runt:${userId}`,
        true,
      );
      if (Array.isArray(cached)) {
        const merged = new Set<number>([
          ...timestamps,
          ...cached.filter((t) => typeof t === "number" && t > cutoff),
        ]);
        timestamps = Array.from(merged).sort((a, b) => a - b);
      }
    } catch {
      // Fallback local
    }
  }

  timestamps.push(now);
  deps.state.runtLocalAttempts.set(userId, timestamps);

  if (deps.kvCache?.isAvailable()) {
    try {
      const ttlSec = Math.ceil(RUNT_WINDOW_MS / 1000);
      await deps.kvCache.set(
        `throttle:runt:${userId}`,
        timestamps,
        ttlSec,
        true,
      );
    } catch {
      // Fallback local
    }
  }
}

export async function acquireRuntInFlightLock(
  deps: RuntThrottleDeps,
  userId: string,
): Promise<void> {
  if (deps.state.runtInFlight.has(userId)) {
    throw new HttpException(
      "Ya hay una consulta RUNT en curso para tu cuenta. Espera unos segundos.",
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }
  if (deps.kvCache?.isAvailable()) {
    const existing = await deps.kvCache
      .get<{ acquiredAt?: number } | boolean>(`lock:runt:${userId}`, true)
      .catch(() => null);
    const isActiveLock =
      existing === true ||
      (typeof existing === "object" &&
        existing !== null &&
        typeof existing.acquiredAt === "number" &&
        Date.now() - existing.acquiredAt < 30_000);
    if (isActiveLock) {
      throw new HttpException(
        "Ya hay una consulta RUNT en curso para tu cuenta. Espera unos segundos.",
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    // AUD-H06: Cloudflare KV requires TTL >= 60s; logical 30s lock expiry is tracked inside payload.
    await deps.kvCache
      .set(`lock:runt:${userId}`, { acquiredAt: Date.now() }, 60, true)
      .catch(() => {});
  }
  deps.state.runtInFlight.add(userId);
}

export async function releaseRuntInFlightLock(
  deps: RuntThrottleDeps,
  userId: string,
): Promise<void> {
  deps.state.runtInFlight.delete(userId);
  if (deps.kvCache?.isAvailable()) {
    await deps.kvCache.delete(`lock:runt:${userId}`, true).catch(() => {});
  }
}

export function buildRuntUpstreamReporter(
  securityAuditService: SecurityAuditService | undefined,
  userId: string,
): RuntUpstreamErrorReporter {
  return ({ plate, reason, upstreamStatus, upstreamCode, path }) => {
    securityAuditService
      ?.recordEvent({
        requestId: `runt-${Date.now()}`,
        eventType: "RUNT_VERIFICATION_UPSTREAM_ERROR",
        severity: AuditSeverity.ERROR,
        clientIp: "server",
        method: "POST",
        path,
        statusCode: HttpStatus.SERVICE_UNAVAILABLE,
        userId,
        details: {
          plate: sanitizeForLog(plate),
          reason,
          upstreamStatus: upstreamStatus ?? null,
          upstreamCode: upstreamCode ?? null,
        },
      })
      .catch(() => {});
  };
}

function buildPlateCooldownKey(
  kind: "full" | "simit",
  userId: string,
  plate: string,
): string {
  return `verifik:cd:${kind}:${userId}:${plate.trim().toUpperCase()}`;
}

export async function getPlateCooldownTimestamp(
  kvCache: KvCacheService,
  kind: "full" | "simit",
  userId: string,
  plate: string,
): Promise<string | null> {
  if (!kvCache?.isAvailable()) return null;
  const raw = await kvCache
    .get<{ syncedAt?: string }>(
      buildPlateCooldownKey(kind, userId, plate),
      true,
    )
    .catch(() => null);
  return typeof raw?.syncedAt === "string" ? raw.syncedAt : null;
}

export async function recordPlateCooldownTimestamp(
  kvCache: KvCacheService,
  kind: "full" | "simit",
  userId: string,
  plate: string,
  at: Date,
): Promise<void> {
  if (!kvCache?.isAvailable()) return;
  const ttl =
    kind === "full" ? FULL_COOLDOWN_KV_TTL_SEC : SIMIT_COOLDOWN_KV_TTL_SEC;
  await kvCache
    .set(
      buildPlateCooldownKey(kind, userId, plate),
      { syncedAt: at.toISOString() },
      ttl,
      true,
    )
    .catch(() => {});
}

export async function evaluateLockedFullCooldown(
  motorcycleModel: Model<GarageMotorcycleDocument>,
  kvCache: KvCacheService,
  userId: string,
  motorcycleId: string,
) {
  const freshMoto = await motorcycleModel.findOne({
    _id: motorcycleId,
    userId,
  });
  if (!freshMoto) throw new NotFoundException("Motocicleta no encontrada");
  const lockedPlateTs = await getPlateCooldownTimestamp(
    kvCache,
    "full",
    userId,
    freshMoto.plate,
  );
  return {
    freshMoto,
    cooldown: evaluateFullVerifikCooldown(freshMoto, Date.now(), lockedPlateTs),
  };
}

export async function evaluateLockedSimitCooldown(
  motorcycleModel: Model<GarageMotorcycleDocument>,
  kvCache: KvCacheService,
  userId: string,
  motorcycleId: string,
) {
  const freshMoto = await motorcycleModel.findOne({
    _id: motorcycleId,
    userId,
  });
  if (!freshMoto) throw new NotFoundException("Motocicleta no encontrada");
  const lockedPlateTs = await getPlateCooldownTimestamp(
    kvCache,
    "simit",
    userId,
    freshMoto.plate,
  );
  return {
    freshMoto,
    cooldown: evaluateSimitCooldown(freshMoto, Date.now(), lockedPlateTs),
  };
}
