import type { Logger } from "@nestjs/common";
import type { KvCacheService } from "../kv/kv-cache.service";
import { sanitizeForLog } from "../common/utils/log-redact.util";
import {
  readBoundedBuffer,
  TOKEN_CACHE_KEY,
  TOKEN_SAFETY_MARGIN_SECONDS,
} from "./skydropx-http.helpers";

export interface SkydropxTokenState {
  memoryToken: { token: string; expiresAtMs: number } | null;
  inflightTokenPromise: Promise<string | null> | null;
}

export interface SkydropxTransportContext {
  logger: Logger;
  kvCache?: KvCacheService;
  tokenState: SkydropxTokenState;
  getClientId: () => string;
  getClientSecret: () => string;
  getBaseUrl: () => string;
  getTimeoutMs: () => number;
  isConfigured: () => boolean;
}

async function exchangeClientCredentials(
  ctx: SkydropxTransportContext,
): Promise<string | null> {
  const clientId = ctx.getClientId();
  const clientSecret = ctx.getClientSecret();
  if (!clientId || !clientSecret) return null;

  const tokenUrl = `${ctx.getBaseUrl()}/oauth/token`;
  try {
    const res = await fetch(tokenUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        grant_type: "client_credentials",
        client_id: clientId,
        client_secret: clientSecret,
      }),
      redirect: "manual",
      signal: AbortSignal.timeout(ctx.getTimeoutMs()),
    });

    if (res.status >= 300 && res.status < 400) {
      ctx.logger.warn(
        `Skydropx OAuth token endpoint returned unexpected redirect (${res.status}) — blocked`,
      );
      return null;
    }

    const buf = await readBoundedBuffer(res, 64 * 1024);
    if (!res.ok) {
      ctx.logger.warn(
        `Skydropx OAuth token exchange failed with status ${res.status}`,
      );
      return null;
    }

    const parsed = JSON.parse(buf.toString("utf8")) as {
      access_token?: string;
      expires_in?: number;
    };
    if (!parsed.access_token || typeof parsed.access_token !== "string") {
      ctx.logger.warn("Skydropx OAuth response missing access_token");
      return null;
    }

    const expiresInSec =
      typeof parsed.expires_in === "number" && parsed.expires_in > 300
        ? parsed.expires_in
        : 7200;
    const ttlSeconds = Math.max(60, expiresInSec - TOKEN_SAFETY_MARGIN_SECONDS);
    const entry = {
      token: parsed.access_token,
      expiresAtMs: Date.now() + ttlSeconds * 1000,
    };
    ctx.tokenState.memoryToken = entry;
    if (ctx.kvCache) {
      await ctx.kvCache
        .set(TOKEN_CACHE_KEY, entry, ttlSeconds, true)
        .catch(() => {});
    }
    return entry.token;
  } catch (err: unknown) {
    ctx.logger.warn(
      `Skydropx OAuth token error: ${sanitizeForLog(err instanceof Error ? err.message : String(err))}`,
    );
    return null;
  }
}

export async function fetchOAuthAccessToken(
  ctx: SkydropxTransportContext,
  forceRefresh = false,
): Promise<string | null> {
  const now = Date.now();
  if (
    !forceRefresh &&
    ctx.tokenState.memoryToken &&
    ctx.tokenState.memoryToken.expiresAtMs > now + 30_000
  ) {
    return ctx.tokenState.memoryToken.token;
  }

  if (!forceRefresh && ctx.kvCache) {
    const cached = await ctx.kvCache
      .get<{ token: string; expiresAtMs: number }>(TOKEN_CACHE_KEY, true)
      .catch(() => null);
    if (cached?.token && cached.expiresAtMs > now + 30_000) {
      ctx.tokenState.memoryToken = cached;
      return cached.token;
    }
  }

  if (ctx.tokenState.inflightTokenPromise) {
    return ctx.tokenState.inflightTokenPromise;
  }

  ctx.tokenState.inflightTokenPromise = exchangeClientCredentials(ctx).finally(
    () => {
      ctx.tokenState.inflightTokenPromise = null;
    },
  );
  return ctx.tokenState.inflightTokenPromise;
}

export async function invalidateCachedAccessToken(
  ctx: SkydropxTransportContext,
): Promise<void> {
  ctx.tokenState.memoryToken = null;
  if (ctx.kvCache) {
    await ctx.kvCache.delete(TOKEN_CACHE_KEY, true).catch(() => {});
  }
}
