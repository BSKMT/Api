import { Logger } from "@nestjs/common";
import type { Request } from "express";
import { getMongoDb } from "../auth/better-auth";
import type { KvCacheService } from "../kv/kv-cache.service";
import { sanitizeForLog } from "../common/utils/log-redact.util";

const WEBHOOK_DEDUP_TTL_SECONDS = 86_400; // 24 hours
const MAX_LOCAL_DEDUP_ENTRIES = 500;
const BIRD_WEBHOOK_DEDUP_COLLECTION = "bird_webhook_dedup";

function isDuplicateKeyError(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    (err as { code?: unknown }).code === 11000
  );
}

export function extractWebhookId(req: Request): string | null {
  const raw = req.headers["webhook-id"];
  const val = Array.isArray(raw) ? raw[0] : raw;
  if (typeof val !== "string") return null;
  const trimmed = val.trim();
  return trimmed.length > 0 && trimmed.length <= 128 ? trimmed : null;
}

export function extractWebhookCorrelationId(
  req: Request & { id?: string; requestId?: string },
): string {
  const headerReqId = req.headers["x-request-id"];
  return (
    req.id ||
    req.requestId ||
    (typeof headerReqId === "string" && headerReqId.trim()
      ? headerReqId.trim()
      : undefined) ||
    "bird-webhook"
  );
}

/**
 * AUD-09: Atomic cross-instance deduplication via MongoDB unique index (with
 * graceful KV + local fallback when MongoDB is unavailable in isolated unit tests).
 */
export class BirdWebhookDedupStore {
  private readonly seenWebhookIds = new Map<string, number>();
  private dedupIndexesReady: Promise<void> | null = null;

  constructor(
    private readonly logger: Logger,
    private readonly kvCache?: KvCacheService,
  ) {}

  private ensureDedupIndexes(): Promise<void> {
    this.dedupIndexesReady ??= (async () => {
      try {
        const col = getMongoDb().collection(BIRD_WEBHOOK_DEDUP_COLLECTION);
        await col.createIndexes([
          { key: { webhookId: 1 }, unique: true },
          { key: { expiresAt: 1 }, expireAfterSeconds: 0 },
        ]);
      } catch (err: unknown) {
        this.dedupIndexesReady = null;
        this.logger.warn(
          `Bird webhook dedup index setup deferred: ${sanitizeForLog(err instanceof Error ? err.message : String(err))}`,
        );
      }
    })();
    return this.dedupIndexesReady;
  }

  private async tryClaimMongoWebhookDedup(
    webhookId: string,
    now: number,
  ): Promise<"claimed" | "duplicate" | null> {
    if (!process.env.MONGODB_URI) {
      return null;
    }
    try {
      await this.ensureDedupIndexes();
      const col = getMongoDb().collection(BIRD_WEBHOOK_DEDUP_COLLECTION);
      await col.insertOne({
        webhookId,
        createdAt: new Date(now),
        expiresAt: new Date(now + WEBHOOK_DEDUP_TTL_SECONDS * 1000),
      });
      this.rememberLocalWebhookId(webhookId);
      return "claimed";
    } catch (err: unknown) {
      if (isDuplicateKeyError(err)) {
        this.rememberLocalWebhookId(webhookId);
        return "duplicate";
      }
      this.logger.warn(
        `MongoDB webhook dedup fallback to KV/local: ${sanitizeForLog(err instanceof Error ? err.message : String(err))}`,
      );
      return null;
    }
  }

  private async isDuplicateInKvDedup(webhookId: string): Promise<boolean> {
    if (!this.kvCache) {
      return false;
    }
    try {
      const seen = await this.kvCache.get<boolean>(
        `bird:wh:${webhookId}`,
        true,
      );
      if (seen === true) {
        return true;
      }
      await this.kvCache
        .set(`bird:wh:${webhookId}`, true, WEBHOOK_DEDUP_TTL_SECONDS, true)
        .catch(() => {});
    } catch {
      // Degrade gracefully when KV is unavailable
    }
    return false;
  }

  async claim(webhookId: string): Promise<"claimed" | "duplicate"> {
    const now = Date.now();
    const localExp = this.seenWebhookIds.get(webhookId);
    if (localExp && localExp > now) {
      return "duplicate";
    }
    if (localExp) {
      this.seenWebhookIds.delete(webhookId);
    }

    const mongoResult = await this.tryClaimMongoWebhookDedup(webhookId, now);
    if (mongoResult) {
      return mongoResult;
    }

    if (await this.isDuplicateInKvDedup(webhookId)) {
      this.rememberLocalWebhookId(webhookId);
      return "duplicate";
    }

    this.rememberLocalWebhookId(webhookId);
    return "claimed";
  }

  private rememberLocalWebhookId(webhookId: string): void {
    if (this.seenWebhookIds.size >= MAX_LOCAL_DEDUP_ENTRIES) {
      const oldest = this.seenWebhookIds.keys().next().value;
      if (oldest !== undefined) {
        this.seenWebhookIds.delete(oldest);
      }
    }
    this.seenWebhookIds.set(
      webhookId,
      Date.now() + WEBHOOK_DEDUP_TTL_SECONDS * 1000,
    );
  }

  async release(webhookId: string): Promise<void> {
    this.seenWebhookIds.delete(webhookId);
    if (process.env.MONGODB_URI) {
      await getMongoDb()
        .collection(BIRD_WEBHOOK_DEDUP_COLLECTION)
        .deleteOne({ webhookId })
        .catch(() => {});
    }
    if (this.kvCache) {
      await this.kvCache.delete(`bird:wh:${webhookId}`, true).catch(() => {});
    }
  }
}
