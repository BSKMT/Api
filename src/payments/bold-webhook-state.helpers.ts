import { BadRequestException } from "@nestjs/common";

export interface ParsedBoldWebhookPayload {
  notificationId?: string;
  eventType?: string;
  paymentId?: string;
  referenceId?: string;
  paymentMethod?: string;
  payerEmail?: string;
  amount?: number;
  currency?: string;
}

export interface BoldWebhookEventLike {
  type?: string;
  notificationId?: string;
  paymentId?: string;
  data?: Record<string, unknown>;
}

export function parseBoldAmount(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (raw && typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    if (typeof obj["total"] === "number" && Number.isFinite(obj["total"])) {
      return obj["total"];
    }
    if (typeof obj["amount"] === "number" && Number.isFinite(obj["amount"])) {
      return obj["amount"];
    }
  }
  return undefined;
}

export function parseBoldCurrency(raw: unknown): string | undefined {
  if (raw && typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    if (typeof obj["currency"] === "string" && obj["currency"].trim()) {
      return obj["currency"].trim().toUpperCase();
    }
  }
  return undefined;
}

export function parseBoldWebhookJson(rawBody: Buffer): Record<string, unknown> {
  if (rawBody.byteLength === 0) {
    throw new BadRequestException("Empty webhook payload");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody.toString("utf-8"));
  } catch {
    throw new BadRequestException("Invalid webhook JSON payload");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new BadRequestException("Webhook payload must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

export function parseBoldWebhookPayload(
  event: Record<string, unknown>,
): ParsedBoldWebhookPayload {
  const data = (event["data"] ?? {}) as Record<string, unknown>;
  const metadata = (data["metadata"] ?? {}) as Record<string, unknown>;
  return {
    notificationId: typeof event["id"] === "string" ? event["id"] : undefined,
    eventType: typeof event["type"] === "string" ? event["type"] : undefined,
    paymentId:
      typeof data["payment_id"] === "string" ? data["payment_id"] : undefined,
    referenceId:
      typeof metadata["reference"] === "string"
        ? metadata["reference"].trim()
        : undefined,
    paymentMethod:
      typeof data["payment_method"] === "string"
        ? data["payment_method"]
        : undefined,
    payerEmail:
      typeof data["payer_email"] === "string" ? data["payer_email"] : undefined,
    amount: parseBoldAmount(data["amount"]),
    currency: parseBoldCurrency(data["amount"]),
  };
}

/**
 * Maps Bold webhook event types to internal transaction statuses.
 * Note: VOID_REJECTED means an attempted void on an approved sale was rejected;
 * the original transaction status MUST remain unchanged (audit-only).
 */
export function mapBoldWebhookStatus(
  eventType: string | undefined,
): string | null {
  switch (eventType) {
    case "SALE_APPROVED":
    case "PAYMENT_APPROVED":
      return "APPROVED";
    case "SALE_REJECTED":
    case "PAYMENT_REJECTED":
      return "REJECTED";
    case "VOID_APPROVED":
    case "PAYMENT_VOIDED":
      return "VOIDED";
    case "PAYMENT_FAILED":
      return "FAILED";
    case "PAYMENT_PROCESSING":
      return "PROCESSING";
    case "VOID_REJECTED":
    default:
      return null;
  }
}

export function mapBoldVoucherStatusShared(boldStatus: string): string | null {
  switch (boldStatus.trim().toUpperCase()) {
    case "APPROVED":
      return "APPROVED";
    case "REJECTED":
      return "REJECTED";
    case "FAILED":
      return "FAILED";
    case "VOIDED":
      return "VOIDED";
    case "PROCESSING":
      return "PROCESSING";
    case "PENDING":
    default:
      return null;
  }
}

export const BOLD_SYNCABLE_STATUSES: readonly string[] = [
  "PENDING",
  "PROCESSING",
  "REJECTED",
  "FAILED",
];

/**
 * Only truly final Bold states may be cached for 24h in KV.
 * REJECTED / FAILED are intentionally excluded because Bold Checkout allows
 * buyers to retry payment on the same order_id (`metadata.reference`) with a
 * new `payment_id`, producing a subsequent `SALE_APPROVED`.
 */
export const BOLD_CACHEABLE_TERMINAL_STATUSES = new Set(["APPROVED", "VOIDED"]);

export function canTransitionBoldStatus(
  currentStatus: string,
  nextStatus: string,
): boolean {
  if (currentStatus === nextStatus) {
    return false;
  }
  if (currentStatus === "PENDING" || currentStatus === "PROCESSING") {
    return true;
  }
  if (currentStatus === "REJECTED" || currentStatus === "FAILED") {
    return (
      nextStatus === "PROCESSING" ||
      nextStatus === "APPROVED" ||
      nextStatus === "VOIDED"
    );
  }
  if (currentStatus === "APPROVED") {
    return nextStatus === "VOIDED";
  }
  return false;
}

export function getAllowedPredecessorBoldStatuses(
  nextStatus: string,
): string[] {
  switch (nextStatus) {
    case "PROCESSING":
      return ["PENDING", "REJECTED", "FAILED"];
    case "APPROVED":
      return ["PENDING", "PROCESSING", "REJECTED", "FAILED"];
    case "REJECTED":
    case "FAILED":
      return ["PENDING", "PROCESSING"];
    case "VOIDED":
      return ["PENDING", "PROCESSING", "APPROVED", "REJECTED", "FAILED"];
    default:
      return [];
  }
}

export function hasBoldVoidWebhookEvent(
  webhookEvents?: readonly BoldWebhookEventLike[],
): boolean {
  if (!webhookEvents || webhookEvents.length === 0) return false;
  return webhookEvents.some(
    (e) => e.type === "VOID_APPROVED" || e.type === "PAYMENT_VOIDED",
  );
}

export function isLocallyExpiredVoidedTransaction(transaction: {
  status: string;
  benefitGranted?: boolean;
  webhookEvents?: readonly BoldWebhookEventLike[];
}): boolean {
  return (
    transaction.status === "VOIDED" &&
    !transaction.benefitGranted &&
    !hasBoldVoidWebhookEvent(transaction.webhookEvents)
  );
}

const APPROVED_WEBHOOK_TYPES = new Set(["SALE_APPROVED", "PAYMENT_APPROVED"]);

function resolveStoredWebhookString(
  parsedValue: string | undefined,
  storedValue: string | undefined,
): string | undefined {
  if (parsedValue) return parsedValue;
  return storedValue && storedValue !== "UNKNOWN" ? storedValue : undefined;
}

export function buildBoldStatusTransitionFilter(
  transactionId: unknown,
  allowedPredecessors: readonly string[],
  recoveringExpiredVoid: boolean,
): Record<string, unknown> {
  const filter: Record<string, unknown> = {
    _id: transactionId,
    status: {
      $in: recoveringExpiredVoid
        ? [...allowedPredecessors, "VOIDED"]
        : [...allowedPredecessors],
    },
  };
  if (recoveringExpiredVoid) {
    filter.benefitGranted = false;
    filter["webhookEvents.type"] = {
      $nin: ["VOID_APPROVED", "PAYMENT_VOIDED"],
    };
  }
  return filter;
}

export function extractApprovedBoldWebhookPayload(
  webhookEvents?: readonly BoldWebhookEventLike[],
): { event: Record<string, unknown>; parsed: ParsedBoldWebhookPayload } | null {
  if (!webhookEvents?.length) {
    return null;
  }
  const entry = [...webhookEvents]
    .reverse()
    .find((e) => Boolean(e.type && APPROVED_WEBHOOK_TYPES.has(e.type)));
  if (!entry) {
    return null;
  }
  const rawEvent: Record<string, unknown> =
    entry.data && typeof entry.data === "object" ? entry.data : {};
  const parsed = parseBoldWebhookPayload(rawEvent);
  parsed.eventType = parsed.eventType ?? entry.type;
  parsed.paymentId = resolveStoredWebhookString(
    parsed.paymentId,
    entry.paymentId,
  );
  parsed.notificationId = resolveStoredWebhookString(
    parsed.notificationId,
    entry.notificationId,
  );
  return { event: rawEvent, parsed };
}

export function buildBoldWebhookDedupFilter(
  parsed: ParsedBoldWebhookPayload,
): Record<string, unknown> {
  const filter: Record<string, unknown> = {};
  if (parsed.notificationId) {
    filter["webhookEvents.notificationId"] = { $ne: parsed.notificationId };
  }
  if (parsed.paymentId && parsed.eventType) {
    filter["webhookEvents"] = {
      $not: {
        $elemMatch: {
          paymentId: parsed.paymentId,
          type: parsed.eventType,
        },
      },
    };
  } else if (!parsed.notificationId && parsed.paymentId) {
    filter["webhookEvents.paymentId"] = { $ne: parsed.paymentId };
  }
  return filter;
}

export function buildBoldWebhookEventRecord(
  event: Record<string, unknown>,
  parsed: ParsedBoldWebhookPayload,
): {
  notificationId: string;
  paymentId: string;
  type: string;
  receivedAt: Date;
  data: Record<string, unknown>;
} {
  return {
    notificationId: parsed.notificationId ?? "UNKNOWN",
    paymentId: parsed.paymentId ?? "UNKNOWN",
    type: parsed.eventType ?? "UNKNOWN",
    receivedAt: new Date(),
    data: event,
  };
}
