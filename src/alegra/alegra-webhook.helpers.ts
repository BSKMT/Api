import { Logger } from "@nestjs/common";
import { Model } from "mongoose";
import type { AlegraInvoiceDocument } from "./schemas/alegra-invoice.schema";
import type { AlegraWebhookPayload } from "./alegra.interfaces";
import { maskReference, sanitizeForLog } from "../common/utils/log-redact.util";
import { isValidAlegraId } from "./alegra.constants";

type WebhookInvoice = NonNullable<AlegraWebhookPayload["message"]>["invoice"];
const REJECTED_STAMP_STATUSES = new Set(["REJECTED", "ERROR", "FAILED"]);
const MAX_WEBHOOK_STRING_LEN = 128;

function sanitizeWebhookString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_WEBHOOK_STRING_LEN) return null;
  return trimmed;
}

function extractWebhookInvoiceNumber(
  numberTemplate?: NonNullable<WebhookInvoice>["numberTemplate"],
): string | null {
  if (!numberTemplate || typeof numberTemplate !== "object") return null;
  const full = sanitizeWebhookString(numberTemplate.fullNumber);
  if (full) return full;
  const prefix = sanitizeWebhookString(numberTemplate.prefix);
  if (prefix) {
    const rawNumber =
      typeof numberTemplate.number === "string" ||
      typeof numberTemplate.number === "number"
        ? String(numberTemplate.number).trim()
        : "";
    return sanitizeWebhookString(`${prefix}${rawNumber}`);
  }
  return null;
}

function buildStampUpdatePatch(
  record: AlegraInvoiceDocument,
  invoice: WebhookInvoice,
): Record<string, unknown> {
  if (!invoice) return {};
  const patch: Record<string, unknown> = {};

  const cufe = sanitizeWebhookString(invoice.stamp?.cufe);
  if (cufe && !record.cufe) {
    patch.cufe = cufe;
    patch.stamped = true;
    patch.stampedAt = record.stampedAt ?? new Date();
  }

  const legalStatus = sanitizeWebhookString(invoice.stamp?.legalStatus);
  if (legalStatus && record.stampStatus !== legalStatus) {
    patch.stampStatus = legalStatus;
    const upper = legalStatus.toUpperCase();
    if (upper.startsWith("STAMPED")) {
      patch.stamped = true;
      patch.stampedAt = record.stampedAt ?? new Date();
    } else if (REJECTED_STAMP_STATUSES.has(upper)) {
      patch.stamped = false;
    }
  }

  const invoiceNumber = extractWebhookInvoiceNumber(invoice.numberTemplate);
  if (invoiceNumber && !record.alegraInvoiceNumber) {
    patch.alegraInvoiceNumber = invoiceNumber;
  }

  return patch;
}

function isCancellationWebhook(
  subject: string,
  invoice: NonNullable<WebhookInvoice>,
): boolean {
  const lowerSubject = subject.toLowerCase();
  const lowerStatus =
    typeof invoice.status === "string" ? invoice.status.toLowerCase() : "";
  return (
    lowerSubject.includes("delete") ||
    lowerSubject.includes("void") ||
    lowerSubject.includes("cancel") ||
    lowerStatus === "void"
  );
}

export async function processInvoiceWebhookEvent(
  invoiceModel: Model<AlegraInvoiceDocument>,
  payload: AlegraWebhookPayload,
  subject: string,
  logger: Logger,
): Promise<void> {
  const invoice = payload?.message?.invoice;
  const rawId =
    invoice &&
    (typeof invoice.id === "string" || typeof invoice.id === "number")
      ? String(invoice.id).trim()
      : "";

  if (!invoice || !isValidAlegraId(rawId)) {
    logger.warn("Alegra invoice webhook without valid invoice data");
    return;
  }

  const logId = sanitizeForLog(rawId);
  const record = await invoiceModel.findOne({ alegraInvoiceId: rawId });
  if (!record) {
    logger.debug(`Alegra webhook for unknown invoiceId=${logId}`);
    return;
  }

  if (isCancellationWebhook(subject, invoice)) {
    await invoiceModel.findOneAndUpdate(
      { alegraInvoiceId: rawId },
      { $set: { status: "CANCELLED" } },
      { returnDocument: "after" },
    );
    logger.log(
      `Alegra invoice cancelled: invoiceId=${logId} ref=${maskReference(record.transactionReference)}`,
    );
    return;
  }

  // Never overwrite a CANCELLED invoice back to PAID via stale/out-of-order webhooks.
  if (record.status === "CANCELLED") {
    logger.debug(
      `Ignoring non-cancellation Alegra webhook for already-cancelled invoiceId=${logId}`,
    );
    return;
  }

  const patch = buildStampUpdatePatch(record, invoice);
  const lowerStatus =
    typeof invoice.status === "string" ? invoice.status.toLowerCase() : "";
  const lowerSubject = subject.toLowerCase();

  if (
    (lowerSubject.includes("edit") || lowerSubject.includes("new")) &&
    lowerStatus !== "draft" &&
    invoice.balance === 0 &&
    record.status !== "PAID"
  ) {
    patch.status = "PAID";
    patch.paidAt = new Date();
    logger.log(
      `Alegra invoice marked paid: invoiceId=${logId} ref=${maskReference(record.transactionReference)}`,
    );
  }

  if (Object.keys(patch).length > 0) {
    await invoiceModel.findOneAndUpdate(
      { alegraInvoiceId: rawId, status: { $ne: "CANCELLED" } },
      { $set: patch },
      { returnDocument: "after" },
    );
  }
}

export async function dispatchAlegraWebhook(
  invoiceModel: Model<AlegraInvoiceDocument>,
  payload: AlegraWebhookPayload,
  inventoryWebhookHandler:
    ((payload: AlegraWebhookPayload) => Promise<void>) | null,
  logger: Logger,
  options?: { rethrowOnError?: boolean },
): Promise<void> {
  const subject = payload?.subject;
  if (!subject || typeof subject !== "string") {
    logger.warn("Alegra webhook received without subject");
    return;
  }

  const safeSubject = sanitizeForLog(subject.slice(0, 100));
  const lowerSubject = safeSubject.toLowerCase();
  logger.log(`Alegra webhook received: subject=${safeSubject}`);
  try {
    if (lowerSubject.includes("invoice")) {
      await processInvoiceWebhookEvent(
        invoiceModel,
        payload,
        safeSubject,
        logger,
      );
    } else if (lowerSubject.includes("client")) {
      logger.debug(`Alegra client webhook: ${safeSubject.slice(0, 80)}`);
    } else if (lowerSubject.includes("item")) {
      logger.debug(`Alegra item webhook: ${safeSubject.slice(0, 80)}`);
    }

    if (
      inventoryWebhookHandler &&
      (lowerSubject.includes("invoice") ||
        lowerSubject.includes("item") ||
        lowerSubject.includes("inventory") ||
        lowerSubject.includes("adjustment") ||
        lowerSubject.includes("transfer"))
    ) {
      await inventoryWebhookHandler(payload);
    }
  } catch (err: unknown) {
    logger.error(
      `Alegra webhook processing failed: ${sanitizeForLog(err instanceof Error ? err.message : String(err))}`,
    );
    if (options?.rethrowOnError) {
      throw err;
    }
  }
}
