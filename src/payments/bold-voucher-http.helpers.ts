import { Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import type { EnvironmentConfig } from "../config/config.interface";
import { maskReference } from "../common/utils/log-redact.util";
import {
  BOLD_ALLOWED_HOSTS,
  BOLD_API_BASE_URL,
  BOLD_FETCH_TIMEOUT_MS,
  BOLD_ORDER_ID_REGEX,
  MAX_BOLD_RESPONSE_BYTES,
  redactBoldSecrets,
  resolveBoldIdentityKey,
} from "./bold-config.helpers";

export interface BoldVoucherFetchResult {
  ok: boolean;
  status?: number;
  body?: Record<string, unknown>;
  reason?: string;
}

async function readChunksBounded(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  chunks: Uint8Array[],
  total: number,
  maxBytes: number,
): Promise<{ ok: true; total: number } | { ok: false; reason: string }> {
  const { done, value } = await reader.read();
  if (done) {
    return { ok: true, total };
  }
  let nextTotal = total;
  if (value) {
    nextTotal += value.byteLength;
    if (nextTotal > maxBytes) {
      await reader.cancel().catch(() => {});
      return { ok: false, reason: "response_too_large" };
    }
    chunks.push(value);
  }
  return readChunksBounded(reader, chunks, nextTotal, maxBytes);
}

async function readBoundedResponseText(
  res: Response,
  maxBytes: number,
): Promise<{ ok: true; text: string } | { ok: false; reason: string }> {
  const contentLength = res.headers.get("content-length");
  if (contentLength) {
    const parsed = Number(contentLength);
    if (Number.isFinite(parsed) && parsed > maxBytes) {
      return { ok: false, reason: "response_too_large" };
    }
  }

  if (!res.body) {
    const text = await res.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      return { ok: false, reason: "response_too_large" };
    }
    return { ok: true, text };
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  const readResult = await readChunksBounded(reader, chunks, 0, maxBytes);
  if (!readResult.ok) {
    return readResult;
  }

  const merged = new Uint8Array(readResult.total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, text: Buffer.from(merged).toString("utf8") };
}

/**
 * Hardened GET https://payments.api.bold.co/v2/payment-voucher/{order_id}
 * - Host allowlist + HTTPS enforcement
 * - redirect: "manual" (blocks 3xx credential leakage)
 * - 10s AbortSignal timeout + 1 MiB response size cap
 * - Secret redaction in logs
 */
export async function fetchBoldPaymentVoucher(
  configService: ConfigService<EnvironmentConfig>,
  logger: Logger,
  reference: string,
): Promise<BoldVoucherFetchResult> {
  const identityKey = resolveBoldIdentityKey(configService);
  if (!identityKey) {
    logger.warn("Cannot sync with Bold: BOLD_IDENTITY_KEY is not configured");
    return { ok: false, reason: "missing_identity_key" };
  }

  const trimmedRef = reference.trim();
  if (!BOLD_ORDER_ID_REGEX.test(trimmedRef)) {
    logger.warn(
      `Cannot sync with Bold: invalid reference format (${maskReference(trimmedRef)})`,
    );
    return { ok: false, reason: "invalid_reference" };
  }

  const url = new URL(
    `/v2/payment-voucher/${encodeURIComponent(trimmedRef)}`,
    BOLD_API_BASE_URL,
  );
  if (url.protocol !== "https:" || !BOLD_ALLOWED_HOSTS.has(url.hostname)) {
    return { ok: false, reason: "disallowed_host" };
  }

  try {
    const res = await fetch(url.toString(), {
      method: "GET",
      headers: {
        Authorization: `x-api-key ${identityKey}`,
        Accept: "application/json",
      },
      redirect: "manual",
      signal: AbortSignal.timeout(BOLD_FETCH_TIMEOUT_MS),
    });

    if (res.status >= 300 && res.status < 400) {
      logger.warn(
        `Bold voucher sync blocked unexpected redirect (${res.status}) for ref ${maskReference(trimmedRef)}`,
      );
      return { ok: false, status: res.status, reason: "redirect_blocked" };
    }

    if (!res.ok) {
      logger.warn(
        `Bold sync API returned ${res.status} for ref ${maskReference(trimmedRef)}`,
      );
      return { ok: false, status: res.status, reason: "http_error" };
    }

    const bounded = await readBoundedResponseText(res, MAX_BOLD_RESPONSE_BYTES);
    if (!bounded.ok) {
      logger.warn(
        `Bold sync API response exceeded ${MAX_BOLD_RESPONSE_BYTES} bytes for ref ${maskReference(trimmedRef)}`,
      );
      return { ok: false, reason: bounded.reason };
    }

    const parsed: unknown = JSON.parse(bounded.text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, reason: "invalid_json_object" };
    }
    return {
      ok: true,
      status: res.status,
      body: parsed as Record<string, unknown>,
    };
  } catch (err: unknown) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    const safeMsg = redactBoldSecrets(rawMsg, [identityKey]);
    logger.warn(
      `Bold sync failed for ref ${maskReference(trimmedRef)}: ${safeMsg}`,
    );
    return { ok: false, reason: safeMsg };
  }
}
