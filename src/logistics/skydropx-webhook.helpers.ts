import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { ShipmentStatus } from "./skydropx.types";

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

function verifyDirectSkydropxSig(
  signature: string,
  rawBody: Buffer,
  secret: string,
): boolean {
  const normalized = signature.startsWith("sha256=")
    ? signature.slice("sha256=".length).trim()
    : signature;
  const expectedHex = createHmac("sha256", secret)
    .update(rawBody)
    .digest("hex");
  const expectedBase64 = createHmac("sha256", secret)
    .update(rawBody)
    .digest("base64");
  return (
    isConstantTimeEqual(normalized.toLowerCase(), expectedHex) ||
    isConstantTimeEqual(normalized, expectedBase64)
  );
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
    return verifyDirectSkydropxSig(skydropxSig, rawBody, cleanSecret);
  }

  const authHeader = pickWebhookHeader(headers, "authorization");
  if (authHeader.toLowerCase().startsWith("hmac ")) {
    const provided = authHeader.slice(5).trim();
    const expectedHex = createHmac("sha256", cleanSecret)
      .update(rawBody)
      .digest("hex");
    return isConstantTimeEqual(provided.toLowerCase(), expectedHex);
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

/**
 * Validates that an external tracking/carrier URL is safe HTTPS with no userInfo.
 */
export function sanitizeExternalHttpsUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 1000) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:") return null;
    if (parsed.username || parsed.password) return null;
    const host = parsed.hostname.toLowerCase();
    if (
      !host ||
      host === "localhost" ||
      host === "127.0.0.1" ||
      host === "::1" ||
      /^(10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host)
    ) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

/**
 * Maps Skydropx `workflow_status` and `tracking_status` strings to BSKMT `ShipmentStatus`.
 */
export function mapSkydropxStatusToShipmentStatus(
  trackingStatus?: string | null,
  workflowStatus?: string | null,
): ShipmentStatus {
  const wf = (workflowStatus ?? "").toLowerCase().trim();
  const tr = (trackingStatus ?? "").toLowerCase().trim();

  if (
    wf === "cancelled" ||
    wf === "canceled" ||
    tr === "cancelled" ||
    tr === "canceled"
  ) {
    return ShipmentStatus.CANCELLED;
  }
  if (wf === "error" || wf === "failed") {
    return ShipmentStatus.ERROR;
  }

  if (tr === "delivered" || tr === "entregado" || tr.includes("delivered")) {
    return ShipmentStatus.DELIVERED;
  }
  if (
    tr === "returned" ||
    tr === "return_to_sender" ||
    tr.includes("returned") ||
    tr.includes("devuelto")
  ) {
    return ShipmentStatus.RETURNED;
  }
  if (
    tr === "exception" ||
    tr === "delivery_attempt" ||
    tr === "failed_attempt" ||
    tr === "incident" ||
    tr.includes("novedad") ||
    tr.includes("exception")
  ) {
    return ShipmentStatus.EXCEPTION;
  }
  if (
    tr === "last_mile" ||
    tr === "out_for_delivery" ||
    tr.includes("out_for_delivery") ||
    tr.includes("reparto")
  ) {
    return ShipmentStatus.OUT_FOR_DELIVERY;
  }
  if (
    tr === "in_transit" ||
    tr === "transit" ||
    tr.includes("transit") ||
    tr.includes("transito")
  ) {
    return ShipmentStatus.IN_TRANSIT;
  }
  if (
    tr === "picked_up" ||
    tr === "pickup" ||
    tr === "collected" ||
    tr.includes("recolect")
  ) {
    return ShipmentStatus.PICKED_UP;
  }
  if (wf === "in_progress" || wf === "pending" || wf === "processing") {
    return ShipmentStatus.LABEL_CREATING;
  }
  if (
    wf === "success" ||
    wf === "completed" ||
    tr === "created" ||
    tr === "label_created" ||
    tr === "pending"
  ) {
    return ShipmentStatus.LABEL_READY;
  }

  return ShipmentStatus.LABEL_READY;
}

export interface ParsedSkydropxWebhookEvent {
  eventType: string;
  skydropxShipmentId: string | null;
  skydropxOrderId: string | null;
  trackingNumber: string | null;
  carrierName: string | null;
  workflowStatus: string | null;
  trackingStatus: string | null;
  labelUrl: string | null;
  trackingUrl: string | null;
  description: string | null;
  location: string | null;
  occurredAt: Date;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function pickStr(
  obj: Record<string, unknown> | null,
  ...keys: string[]
): string | null {
  if (!obj) return null;
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "string" && val.trim()) {
      return val.trim();
    }
  }
  return null;
}

export function extractSkydropxWebhookEvent(
  payload: Record<string, unknown>,
): ParsedSkydropxWebhookEvent {
  const data = asRecord(payload.data) ?? payload;
  const attrs = asRecord(data.attributes) ?? data;
  const shipmentNode = asRecord(payload.shipment) ?? asRecord(data.shipment);
  const trackingNode = asRecord(payload.tracking) ?? asRecord(data.tracking);

  const eventType =
    pickStr(payload, "event", "event_type", "type") ??
    pickStr(data, "type") ??
    "shipment.updated";

  const skydropxShipmentId =
    pickStr(shipmentNode, "id") ??
    pickStr(data, "shipment_id", "id") ??
    pickStr(attrs, "shipment_id");

  const skydropxOrderId =
    pickStr(attrs, "order_id") ?? pickStr(data, "order_id");

  const trackingNumber =
    pickStr(attrs, "master_tracking_number", "tracking_number") ??
    pickStr(trackingNode, "tracking_number") ??
    pickStr(shipmentNode, "master_tracking_number", "tracking_number");

  const carrierName =
    pickStr(attrs, "carrier_name", "carrier") ??
    pickStr(trackingNode, "carrier_name", "carrier") ??
    pickStr(shipmentNode, "carrier_name");

  const workflowStatus =
    pickStr(attrs, "workflow_status") ??
    pickStr(shipmentNode, "workflow_status");

  const trackingStatus =
    pickStr(attrs, "tracking_status", "current_status", "status") ??
    pickStr(trackingNode, "current_status", "status") ??
    pickStr(shipmentNode, "tracking_status");

  const labelUrl = sanitizeExternalHttpsUrl(
    pickStr(attrs, "label_url") ?? pickStr(shipmentNode, "label_url"),
  );
  const trackingUrl = sanitizeExternalHttpsUrl(
    pickStr(attrs, "tracking_url_provider", "tracking_url") ??
      pickStr(shipmentNode, "tracking_url_provider", "tracking_url"),
  );

  const description =
    pickStr(attrs, "description", "message", "status_detail") ??
    pickStr(trackingNode, "description", "message");

  const location =
    pickStr(attrs, "location", "city") ?? pickStr(trackingNode, "location");

  const rawDate =
    pickStr(attrs, "updated_at", "occurred_at", "date", "created_at") ??
    pickStr(payload, "timestamp", "created_at");
  const parsedDate = rawDate ? new Date(rawDate) : new Date();
  const occurredAt = Number.isNaN(parsedDate.getTime())
    ? new Date()
    : parsedDate;

  return {
    eventType,
    skydropxShipmentId,
    skydropxOrderId,
    trackingNumber,
    carrierName,
    workflowStatus,
    trackingStatus,
    labelUrl,
    trackingUrl,
    description,
    location,
    occurredAt,
  };
}
