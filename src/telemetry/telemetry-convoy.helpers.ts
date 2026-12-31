import {
  BadRequestException,
  HttpException,
  HttpStatus,
  type Logger,
} from "@nestjs/common";
import type { ConfigService } from "@nestjs/config";
import { randomBytes } from "node:crypto";
import type { Model } from "mongoose";
import type {
  ConvoyGroupDocument,
  ConvoyLivePosition,
  ConvoyMemberEntry,
} from "./schemas/convoy-group.schema";
import type { BirdRealtimeService } from "../bird/bird-realtime.service";
import type { KvCacheService } from "../kv/kv-cache.service";
import type { EnvironmentConfig } from "../config/config.interface";

export const LIVE_POSITION_TTL_MS = 5 * 60 * 1000; // 5 min freshness window
export const CONVOY_INACTIVITY_TTL_MS = 24 * 60 * 60 * 1000; // 24 h inactivity expiration
export const MAX_CONVOY_MEMBERS = 120;
export const MAX_ACTIVE_CONVOYS_PER_USER = 20;
export const MAX_FAILED_JOIN_ATTEMPTS = 5;
export const FAILED_JOIN_WINDOW_SEC = 300;
export const MIN_EDGE_SECRET_LENGTH = 32;

const CONVOY_CODE_PATTERN = /^[A-Z0-9-]{4,24}$/;
const CONVOY_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export interface TelemetryActor {
  userId: string;
  betterAuthId: string;
  displayName: string;
}

export interface PublicConvoyMember {
  userId: string;
  displayName: string;
  role: ConvoyMemberEntry["role"];
  motorcycleName: string;
  plate: string | null;
  joinedAt: Date;
  pinned: boolean;
  isAnonymous: boolean;
}

export interface ConvoyServiceDeps {
  convoyModel: Model<ConvoyGroupDocument>;
  configService: ConfigService<EnvironmentConfig>;
  logger: Logger;
  birdRealtime?: BirdRealtimeService;
  kvCache?: KvCacheService;
}

/**
 * SEC-06: Generates a 40-bit entropy convoy join code (`BSK-XXXX-XXXX`).
 */
export function generateHighEntropyConvoyCode(): string {
  const bytes = randomBytes(8);
  let partA = "";
  let partB = "";
  for (let i = 0; i < 4; i++) {
    partA += CONVOY_CODE_ALPHABET[bytes[i] % CONVOY_CODE_ALPHABET.length];
    partB += CONVOY_CODE_ALPHABET[bytes[i + 4] % CONVOY_CODE_ALPHABET.length];
  }
  return `BSK-${partA}-${partB}`;
}

/**
 * SEC-07: Strips internal `betterAuthId` and peer-only PII (`plate`, `pinned`,
 * and anonymous name/bike) before returning convoy members over REST.
 */
export function toPublicConvoyMember(
  member: ConvoyMemberEntry,
  viewerUserId: string,
): PublicConvoyMember {
  const isSelf = member.userId === viewerUserId;
  const hideIdentity = Boolean(member.isAnonymous) && !isSelf;
  return {
    userId: member.userId,
    displayName: hideIdentity ? "Piloto Anónimo" : member.displayName,
    role: member.role,
    motorcycleName: hideIdentity ? "Motocicleta" : member.motorcycleName,
    plate: isSelf ? (member.plate ?? null) : null,
    joinedAt: member.joinedAt,
    pinned: isSelf ? Boolean(member.pinned) : false,
    isAnonymous: Boolean(member.isAnonymous),
  };
}

/**
 * SEC-07: Enforces anonymous mode server-side by redacting identity, bike model,
 * and GPS telemetry whenever `isAnonymous === true`.
 */
export function toPublicConvoyPosition(
  pos: ConvoyLivePosition,
): ConvoyLivePosition {
  if (!pos.isAnonymous) {
    return pos;
  }
  return {
    ...pos,
    displayName: "Piloto Anónimo",
    motorcycleName: "Motocicleta",
    lat: 0,
    lng: 0,
    speedKmh: 0,
    bearing: 0,
    leanAngleDeg: 0,
    isAnonymous: true,
  };
}

export function normalizeConvoyCode(raw: string): string {
  const clean = raw.trim().toUpperCase();
  if (!CONVOY_CODE_PATTERN.test(clean)) {
    throw new BadRequestException(
      "Código de convoy inválido (ej. BSK-7K9P-M4R2)",
    );
  }
  return clean;
}

export function filterFreshPositions(
  positions: ConvoyLivePosition[],
  nowMs = Date.now(),
): ConvoyLivePosition[] {
  return (positions ?? [])
    .filter(
      (p) => nowMs - new Date(p.updatedAt).getTime() <= LIVE_POSITION_TTL_MS,
    )
    .map(toPublicConvoyPosition);
}

export function isGroupExpired(
  lastActivityAt: Date | null | undefined,
  nowMs: number,
): boolean {
  if (!lastActivityAt) return false;
  return nowMs - new Date(lastActivityAt).getTime() > CONVOY_INACTIVITY_TTL_MS;
}

export async function enforceFailedJoinBackoff(
  kvCache: KvCacheService | undefined,
  userId: string,
): Promise<void> {
  if (!kvCache?.isAvailable()) return;
  const key = `convoy:join_fail:${userId}`;
  const state = await kvCache
    .get<{ count?: number }>(key, true)
    .catch(() => null);
  if ((state?.count ?? 0) >= MAX_FAILED_JOIN_ATTEMPTS) {
    throw new HttpException(
      "Demasiados intentos fallidos de unión a caravanas. Intenta nuevamente en unos minutos.",
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }
}

export async function recordFailedJoinAttempt(
  kvCache: KvCacheService | undefined,
  userId: string,
): Promise<void> {
  if (!kvCache?.isAvailable()) return;
  const key = `convoy:join_fail:${userId}`;
  const state = await kvCache
    .get<{ count?: number }>(key, true)
    .catch(() => null);
  const nextCount = (state?.count ?? 0) + 1;
  await kvCache
    .set(key, { count: nextCount }, FAILED_JOIN_WINDOW_SEC, true)
    .catch(() => {});
}

export function resolveInternalEdgeSecret(
  configService: ConfigService<EnvironmentConfig>,
): string {
  const edgeSecret =
    configService
      .get<string>("INTERNAL_EDGE_SECRET", { infer: true })
      ?.trim() ?? "";
  if (edgeSecret.length < MIN_EDGE_SECRET_LENGTH) {
    throw new BadRequestException(
      "Secreto de firma Edge no configurado correctamente en el servidor",
    );
  }
  return edgeSecret;
}

export async function evictRiderFromEdge(
  deps: Pick<ConvoyServiceDeps, "configService" | "logger">,
  code: string,
  userId: string,
): Promise<void> {
  const edgeSecret =
    deps.configService
      .get<string>("INTERNAL_EDGE_SECRET", { infer: true })
      ?.trim() ?? "";
  if (edgeSecret.length < MIN_EDGE_SECRET_LENGTH) return;
  try {
    const res = await fetch(
      `https://edge.bskmt.com/convoy/${encodeURIComponent(code)}/evict`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-edge-secret": edgeSecret,
        },
        body: JSON.stringify({ userId }),
        redirect: "manual",
        signal: AbortSignal.timeout(3000),
      },
    );
    await res.body?.cancel().catch(() => {});
  } catch (err: unknown) {
    deps.logger.warn(
      `Edge convoy eviction failed (best-effort) for code=${code}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}
