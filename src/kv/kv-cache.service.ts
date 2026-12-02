import { timingSafeEqual } from "node:crypto";
import { Injectable, Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import type { EnvironmentConfig } from "../config/config.interface";
import { sanitizeForLog } from "../common/utils/log-redact.util";
import {
  KvCircuitBreaker,
  KvHmacHelper,
  fetchWithTimeout,
  type SealedValue,
} from "./kv-cache.helpers";

const CF_HEX_ID_PATTERN = /^[a-f0-9]{32}$/i;
const MIN_KV_TTL_SECONDS = 60;
const MAX_INVALIDATE_PAGES = 20;

@Injectable()
export class KvCacheService {
  private readonly logger = new Logger(KvCacheService.name);
  private readonly enabled: boolean;
  private readonly accountId: string;
  private readonly publicNsId: string;
  private readonly privateNsId: string;
  private readonly apiToken: string;
  private readonly baseUrl: string;

  private readonly breaker: KvCircuitBreaker;
  private readonly hmac: KvHmacHelper;

  constructor(
    private readonly configService: ConfigService<EnvironmentConfig>,
  ) {
    const rawAccountId = (process.env.CF_ACCOUNT_ID ?? "").trim();
    const rawPublicNsId = (process.env.CF_KV_NAMESPACE_ID_PUBLIC ?? "").trim();
    const rawPrivateNsId = (
      process.env.CF_KV_NAMESPACE_ID_PRIVATE ?? ""
    ).trim();
    this.accountId = CF_HEX_ID_PATTERN.test(rawAccountId) ? rawAccountId : "";
    this.publicNsId = CF_HEX_ID_PATTERN.test(rawPublicNsId)
      ? rawPublicNsId
      : "";
    this.privateNsId = CF_HEX_ID_PATTERN.test(rawPrivateNsId)
      ? rawPrivateNsId
      : "";
    this.apiToken = (process.env.CF_KV_API_TOKEN ?? "").trim();
    this.enabled =
      (process.env.CF_KV_ENABLED ?? "").trim().toLowerCase() === "true" &&
      Boolean(
        this.accountId &&
        (this.publicNsId || this.privateNsId) &&
        this.apiToken,
      );
    this.baseUrl = `https://api.cloudflare.com/client/v4/accounts/${this.accountId}/storage/kv/namespaces`;

    this.breaker = new KvCircuitBreaker(5, 30000, this.logger);
    this.hmac = new KvHmacHelper((process.env.BETTER_AUTH_SECRET ?? "").trim());
  }

  isAvailable(): boolean {
    return this.enabled && !this.breaker.isOpen();
  }

  private getNamespaceId(isPrivate: boolean): string {
    return isPrivate ? this.privateNsId : this.publicNsId;
  }

  private buildMacPayload(
    isPrivate: boolean,
    key: string,
    exp: number,
    value: unknown,
  ): string {
    return JSON.stringify([isPrivate ? "private" : "public", key, exp, value]);
  }

  async get<T>(key: string, isPrivate = false): Promise<T | null> {
    if (!this.enabled || this.breaker.isOpen()) return null;
    const nsId = this.getNamespaceId(isPrivate);
    if (!nsId) return null;
    const safeKey = sanitizeForLog(key);

    try {
      const res = await fetchWithTimeout(
        `${this.baseUrl}/${nsId}/values/${encodeURIComponent(key)}`,
        { headers: { Authorization: `Bearer ${this.apiToken}` } },
        2500,
      );

      if (res.status === 404) {
        this.breaker.recordSuccess();
        return null;
      }
      if (!res.ok) {
        this.logger.warn(
          `KV GET failed for key "${safeKey}": ${res.status} ${res.statusText}`,
        );
        this.breaker.recordFailure();
        return null;
      }

      const text = await res.text();
      const sealed = JSON.parse(text) as SealedValue<T>;
      if (
        !sealed ||
        typeof sealed.h !== "string" ||
        sealed.v === undefined ||
        typeof sealed.e !== "number" ||
        !Number.isFinite(sealed.e)
      ) {
        return null;
      }

      if (Date.now() > sealed.e) {
        this.breaker.recordSuccess();
        return null;
      }

      const expectedTag = await this.hmac.computeTag(
        this.buildMacPayload(isPrivate, key, sealed.e, sealed.v),
      );
      const bufA = Buffer.from(sealed.h, "utf8");
      const bufB = Buffer.from(expectedTag, "utf8");
      if (bufA.length !== bufB.length || !timingSafeEqual(bufA, bufB)) {
        this.logger.warn(`KV integrity check failed for key: ${safeKey}`);
        return null;
      }

      this.breaker.recordSuccess();
      return sealed.v;
    } catch (err) {
      this.logger.warn(
        `KV GET exception for key "${safeKey}": ${(err as Error).message}`,
      );
      this.breaker.recordFailure();
      return null;
    }
  }

  async set<T>(
    key: string,
    value: T,
    ttlSeconds: number,
    isPrivate = false,
  ): Promise<void> {
    if (!this.enabled || this.breaker.isOpen()) return;
    const nsId = this.getNamespaceId(isPrivate);
    if (!nsId) return;
    const safeKey = sanitizeForLog(key);

    const requestedTtl =
      typeof ttlSeconds === "number" &&
      Number.isFinite(ttlSeconds) &&
      ttlSeconds > 0
        ? Math.floor(ttlSeconds)
        : MIN_KV_TTL_SECONDS;
    const effectiveKvTtl = Math.max(MIN_KV_TTL_SECONDS, requestedTtl);
    const expiresAtMs = Date.now() + requestedTtl * 1000;

    try {
      const tag = await this.hmac.computeTag(
        this.buildMacPayload(isPrivate, key, expiresAtMs, value),
      );
      const sealed: SealedValue<T> = { v: value, e: expiresAtMs, h: tag };
      const body = JSON.stringify(sealed);

      const url = new URL(
        `${this.baseUrl}/${nsId}/values/${encodeURIComponent(key)}`,
      );
      url.searchParams.set("expiration_ttl", String(effectiveKvTtl));

      const res = await fetchWithTimeout(
        url,
        {
          method: "PUT",
          headers: {
            Authorization: `Bearer ${this.apiToken}`,
            "Content-Type": "application/json",
          },
          body,
        },
        3000,
      );

      if (res.ok) {
        this.breaker.recordSuccess();
      } else {
        this.logger.warn(
          `KV PUT failed for key "${safeKey}": ${res.status} ${res.statusText}`,
        );
        this.breaker.recordFailure();
      }
    } catch (err) {
      this.logger.warn(
        `KV PUT exception for key "${safeKey}": ${(err as Error).message}`,
      );
      this.breaker.recordFailure();
    }
  }

  async delete(key: string, isPrivate = false): Promise<void> {
    if (!this.enabled || this.breaker.isOpen()) return;
    const nsId = this.getNamespaceId(isPrivate);
    if (!nsId) return;
    const safeKey = sanitizeForLog(key);

    try {
      const res = await fetchWithTimeout(
        `${this.baseUrl}/${nsId}/values/${encodeURIComponent(key)}`,
        {
          method: "DELETE",
          headers: { Authorization: `Bearer ${this.apiToken}` },
        },
        2500,
      );

      if (res.ok || res.status === 404) {
        this.breaker.recordSuccess();
      } else {
        this.logger.warn(
          `KV DELETE failed for key "${safeKey}": ${res.status} ${res.statusText}`,
        );
        this.breaker.recordFailure();
      }
    } catch (err) {
      this.logger.warn(
        `KV DELETE exception for key "${safeKey}": ${(err as Error).message}`,
      );
      this.breaker.recordFailure();
    }
  }

  async invalidatePrefix(prefix: string, isPrivate = false): Promise<void> {
    if (!this.enabled || this.breaker.isOpen()) return;
    const nsId = this.getNamespaceId(isPrivate);
    if (!nsId) return;

    try {
      let cursor: string | undefined;
      for (let page = 0; page < MAX_INVALIDATE_PAGES; page++) {
        const listUrl = new URL(`${this.baseUrl}/${nsId}/keys`);
        listUrl.searchParams.set("prefix", prefix);
        listUrl.searchParams.set("limit", "1000");
        if (cursor) {
          listUrl.searchParams.set("cursor", cursor);
        }

        const res = await fetchWithTimeout(
          listUrl,
          { headers: { Authorization: `Bearer ${this.apiToken}` } },
          2000,
        );

        if (!res.ok) {
          this.breaker.recordFailure();
          return;
        }

        const data = (await res.json()) as {
          result?: { name: string }[];
          result_info?: { count?: number; cursor?: string };
        };
        const keys = (data.result ?? []).map((k) => k.name);
        if (keys.length > 0) {
          const delRes = await fetchWithTimeout(
            `${this.baseUrl}/${nsId}/bulk/delete`,
            {
              method: "POST",
              headers: {
                Authorization: `Bearer ${this.apiToken}`,
                "Content-Type": "application/json",
              },
              body: JSON.stringify(keys),
            },
            2000,
          );
          if (!delRes.ok) {
            this.breaker.recordFailure();
            return;
          }
        }

        cursor = data.result_info?.cursor;
        if (!cursor) {
          this.breaker.recordSuccess();
          return;
        }
      }
      this.breaker.recordSuccess();
    } catch {
      this.breaker.recordFailure();
    }
  }
}
