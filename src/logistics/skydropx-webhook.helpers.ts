import { createHash, createHmac, timingSafeEqual } from "node:crypto";

export {
  extractSkydropxWebhookEvent,
  mapSkydropxStatusToShipmentStatus,
  sanitizeExternalHttpsUrl,
  type ParsedSkydropxWebhookEvent,
} from "./skydropx-webhook-payload.helpers";

const MAX_REPLAY_SKEW_SECONDS = 300; // 5 minutes

export function isConstantTimeEqual(a: string, b: string): boolean {
  if (!a || !b) return false;
  const hashA = createHash("sha256").update(a, "utf8").digest();
  const hashB = createHash("sha256").update(b, "utf8").digest();
  return timingSafeEqual(hashA, hashB);
}

/**
 * Verifies Skydropx webhook HMAC-SHA256 signatures over the exact raw request body.
 * Supports:
 *  - `X-Skydropx-Signature: t=<unix_ts>,v1=<hex_hmac_sha256>` (with 5-min replay protection)
 *  - `X-Skydropx-Signature: <hex_hmac_sha256>` or `sha256=<hex>`
 *  - `X-Webhook-Signature: <hex_hmac_sha256>`
 *  - `Authorization: HMAC <hex_hmac_sha256>`
 *
 * Fail-closed: returns false whenever secret or signature is missing or invalid.
 */
function pickWebhookHeader(
  headers: Record<string, string | string[] | undefined>,
  name: string,
): string {
  const val = headers[name.toLowerCase()];
  const first = Array.isArray(val) ? val[0] : val;
  return typeof first === "string" ? first.trim() : "";
}

function verifyTimestampedSkydropxSig(
  signature: string,
  rawBody: Buffer,
  secret: string,
  nowMs: number,
): boolean {
  const parts = new Map<string, string>();
  for (const segment of signature.split(",")) {
    const eqIdx = segment.indexOf("=");
    if (eqIdx > 0) {
      parts.set(
        segment.slice(0, eqIdx).trim(),
        segment.slice(eqIdx + 1).trim(),
      );
    }
  }
  const tsStr = parts.get("t") ?? "";
  const v1 = parts.get("v1") ?? "";
  const tsNum = Number(tsStr);
  if (
    !Number.isFinite(tsNum) ||
    Math.abs(Math.floor(nowMs / 1000) - tsNum) > MAX_REPLAY_SKEW_SECONDS
  ) {
    return false;
  }
  const signedPayload = `${tsStr}.${rawBody.toString("utf8")}`;
  const expected = createHmac("sha256", secret)
    .update(signedPayload, "utf8")
    .digest("hex");
  return isConstantTimeEqual(v1.toLowerCase(), expected.toLowerCase());
}

function isFreshRequestTimestamp(tsHeader: string, nowMs: number): boolean {
  const tsNum = Number(tsHeader);
  return (
    Number.isFinite(tsNum) &&
    Math.abs(Math.floor(nowMs / 1000) - tsNum) <= MAX_REPLAY_SKEW_SECONDS
  );
}

function buildSignedPayloads(rawBody: Buffer, tsHeader: string): Buffer[] {
  if (!tsHeader) return [rawBody];
  const rawText = rawBody.toString("utf8");
  return [
    rawBody,
    Buffer.from(`${tsHeader}.${rawText}`, "utf8"),
    Buffer.from(`${tsHeader}${rawText}`, "utf8"),
    Buffer.from(`${tsHeader}:${rawText}`, "utf8"),
    Buffer.from(`${rawText}${tsHeader}`, "utf8"),
  ];
}

function verifyDirectSkydropxSig(
  signature: string,
  rawBody: Buffer,
  secret: string,
  tsHeader: string,
  nowMs: number,
): boolean {
  const normalized = signature
    .replace(/^(sha512=|sha256=|hmac\s+)/i, "")
    .trim();
  if (!normalized) return false;
  if (tsHeader && !isFreshRequestTimestamp(tsHeader, nowMs)) return false;

  const isSha512Shape =
    /^[0-9a-f]{128}$/i.test(normalized) || normalized.length === 88;
  const algorithms: Array<"sha512" | "sha256"> = isSha512Shape
    ? ["sha512", "sha256"]
    : ["sha256", "sha512"];
  const payloads = buildSignedPayloads(rawBody, tsHeader);

  for (const alg of algorithms) {
    for (const payload of payloads) {
      const expectedHex = createHmac(alg, secret).update(payload).digest("hex");
      const expectedBase64 = createHmac(alg, secret)
        .update(payload)
        .digest("base64");
      if (
        isConstantTimeEqual(normalized.toLowerCase(), expectedHex) ||
        isConstantTimeEqual(normalized, expectedBase64)
      ) {
        return true;
      }
    }
  }
  return false;
}

export function verifySkydropxWebhookSignature(
  rawBody: Buffer,
  headers: Record<string, string | string[] | undefined>,
  secret: string,
  nowMs = Date.now(),
): boolean {
  const cleanSecret = secret.trim();
  if (!cleanSecret || !rawBody || rawBody.byteLength === 0) {
    return false;
  }

  const tsHeader = pickWebhookHeader(headers, "x-request-timestamp");
  const skydropxSig =
    pickWebhookHeader(headers, "x-skydropx-signature") ||
    pickWebhookHeader(headers, "x-webhook-signature");
  if (skydropxSig) {
    if (skydropxSig.includes("t=") && skydropxSig.includes("v1=")) {
      return verifyTimestampedSkydropxSig(
        skydropxSig,
        rawBody,
        cleanSecret,
        nowMs,
      );
    }
    return verifyDirectSkydropxSig(
      skydropxSig,
      rawBody,
      cleanSecret,
      tsHeader,
      nowMs,
    );
  }

  const authHeader = pickWebhookHeader(headers, "authorization");
  if (authHeader.toLowerCase().startsWith("hmac ")) {
    return verifyDirectSkydropxSig(
      authHeader.slice(5),
      rawBody,
      cleanSecret,
      tsHeader,
      nowMs,
    );
  }

  return false;
}

/**
 * Prototype-pollution-safe JSON parser for untrusted webhook bodies.
 */
export function parseSafeWebhookJson(
  rawText: string,
): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(rawText, (key, value: unknown) => {
      if (key === "__proto__" || key === "constructor" || key === "prototype") {
        return undefined;
      }
      return value;
    });
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

export function computeWebhookDedupHash(rawBody: Buffer | string): string {
  return createHash("sha256").update(rawBody).digest("hex");
}
