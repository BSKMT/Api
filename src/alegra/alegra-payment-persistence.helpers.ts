import { Logger } from "@nestjs/common";
import { Model } from "mongoose";
import type { AlegraInvoiceDocument } from "./schemas/alegra-invoice.schema";
import type {
  AlegraBillingContext,
  CreatedInvoiceData,
} from "./alegra.interfaces";
import type { NotificationsService } from "../notifications/notifications.service";
import {
  NotificationType,
  NotificationPriority,
} from "../notifications/schemas/notification.schema";
import { maskReference, sanitizeForLog } from "../common/utils/log-redact.util";
import { ALEGRA_PROCESSING_STALE_MS } from "./alegra.constants";

export interface SaveApprovedInvoiceParams {
  context: AlegraBillingContext;
  invoiceData: CreatedInvoiceData;
  contactId: string;
  paymentId: string | null;
  emailed: boolean;
}

export function isInvoiceStamped(invoiceData: CreatedInvoiceData): boolean {
  if (invoiceData.cufe && invoiceData.cufe.trim().length > 0) return true;
  return Boolean(invoiceData.stampStatus?.toUpperCase().startsWith("STAMPED"));
}

export function resolveStampStatus(
  invoiceData: CreatedInvoiceData,
  stamped: boolean,
): string {
  if (invoiceData.stampStatus) return invoiceData.stampStatus;
  return stamped ? "STAMPED_AND_ACCEPTED" : "PENDING";
}

function resolvePersistedStatus(
  paymentId: string | null,
  stamped: boolean,
): string {
  if (paymentId) return "PAID";
  return stamped ? "STAMPED" : "CREATED";
}

function isDuplicateKeyError(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  return (err as { code?: number }).code === 11000;
}

/**
 * Atomically acquires a distributed processing lock for (transactionReference, purpose)
 * before calling Alegra APIs, preventing duplicate DIAN electronic invoices under
 * concurrent Bold webhooks, voucher syncs, or user retry clicks (OWASP A08 / PR.DS-05).
 */
export async function claimInvoiceProcessingLock(
  invoiceModel: Model<AlegraInvoiceDocument>,
  context: AlegraBillingContext,
  logger: Logger,
): Promise<boolean> {
  const staleCutoff = new Date(Date.now() - ALEGRA_PROCESSING_STALE_MS);
  const claimSet = {
    userId: context.userId,
    transactionReference: context.transactionReference,
    purpose: context.purpose,
    alegraInvoiceId: "0",
    alegraContactId: "0",
    amount: context.amount,
    description: context.description,
    paymentMethod: context.paymentMethod ?? null,
    itemsSnapshot: context.items ?? null,
    status: "PROCESSING",
    errorMessage: null,
  };

  // 1. Reclaim an existing FAILED or stale PROCESSING record (never an already-issued invoice)
  const reclaimed = await invoiceModel.findOneAndUpdate(
    {
      transactionReference: context.transactionReference,
      purpose: context.purpose,
      alegraInvoiceId: "0",
      $or: [
        { status: "FAILED" },
        { status: "PROCESSING", updatedAt: { $lt: staleCutoff } },
      ],
    },
    { $set: claimSet },
    { returnDocument: "after" },
  );
  if (reclaimed) return true;

  // 2. Fast-path check if a non-reclaimable record already exists
  const existing = await invoiceModel.findOne({
    transactionReference: context.transactionReference,
    purpose: context.purpose,
  });
  if (existing) {
    logger.log(
      `Alegra invoice already claimed/exists (status=${existing.status}) for ref=${maskReference(context.transactionReference)} — skipping`,
    );
    return false;
  }

  // 3. Atomic unique-index insert to claim fresh invoicing ownership
  try {
    await invoiceModel.create(claimSet);
    return true;
  } catch (err: unknown) {
    if (isDuplicateKeyError(err)) {
      logger.log(
        `Concurrent Alegra invoicing claim detected for ref=${maskReference(context.transactionReference)} — skipping`,
      );
      return false;
    }
    throw err;
  }
}

export async function hasExistingIssuedInvoice(
  invoiceModel: Model<AlegraInvoiceDocument>,
  transactionReference: string,
  purpose: string,
): Promise<boolean> {
  const existing = await invoiceModel
    .findOne({ transactionReference, purpose })
    .select("alegraInvoiceId status")
    .lean();
  return Boolean(
    existing &&
    existing.alegraInvoiceId !== "0" &&
    existing.status !== "FAILED",
  );
}

export async function saveApprovedInvoice(
  invoiceModel: Model<AlegraInvoiceDocument>,
  notificationsService: NotificationsService,
  logger: Logger,
  params: SaveApprovedInvoiceParams,
): Promise<void> {
  const { context, invoiceData, contactId, paymentId, emailed } = params;
  const stamped = isInvoiceStamped(invoiceData);
  const stampStatus = resolveStampStatus(invoiceData, stamped);
  const status = resolvePersistedStatus(paymentId, stamped);
  const now = new Date();

  await invoiceModel.findOneAndUpdate(
    {
      transactionReference: context.transactionReference,
      purpose: context.purpose,
    },
    {
      $set: {
        userId: context.userId,
        transactionReference: context.transactionReference,
        purpose: context.purpose,
        alegraInvoiceId: invoiceData.invoiceId,
        alegraInvoiceNumber: invoiceData.invoiceNumber,
        alegraContactId: contactId,
        alegraPaymentId: paymentId,
        stamped,
        stampStatus,
        cufe: invoiceData.cufe,
        description: context.description,
        paymentMethod: context.paymentMethod ?? null,
        itemsSnapshot: context.items ?? null,
        emailed,
        amount: context.amount,
        status,
        paidAt: paymentId ? now : null,
        emailedAt: emailed ? now : null,
        stampedAt: stamped ? now : null,
        errorMessage: null,
      },
    },
    { upsert: true, returnDocument: "after" },
  );

  try {
    await notificationsService.create({
      userId: context.userId,
      type: NotificationType.INVOICE_CREATED,
      title: "Factura electrónica generada",
      message: `Tu factura electrónica ha sido generada${emailed ? " y enviada a tu correo" : ""}. Referencia: ${context.transactionReference}.`,
      priority: NotificationPriority.MEDIUM,
      metadata: {
        alegraInvoiceId: invoiceData.invoiceId,
        amount: context.amount,
        purpose: context.purpose,
      },
      relatedReference: context.transactionReference,
      notifyCategory: "Membresia y pagos",
    });
  } catch (err: unknown) {
    logger.warn(
      `Non-fatal: failed to send INVOICE_CREATED notification for ref=${maskReference(context.transactionReference)}: ${sanitizeForLog(err instanceof Error ? err.message : String(err))}`,
    );
  }

  logger.log(
    `Alegra invoicing completed: ref=${maskReference(context.transactionReference)} invoiceId=${sanitizeForLog(invoiceData.invoiceId)} stamped=${stamped} paymentId=${paymentId ? sanitizeForLog(paymentId) : "n/a"} emailed=${emailed}`,
  );
}

export async function recordFailedInvoice(
  invoiceModel: Model<AlegraInvoiceDocument>,
  notificationsService: NotificationsService,
  context: AlegraBillingContext,
  errorMessage: string,
  logger: Logger,
): Promise<void> {
  try {
    // Only mark FAILED if no real DIAN invoice ID has been issued yet (alegraInvoiceId === "0").
    // Prevents clobbering an already-created invoice when post-creation steps fail.
    const updated = await invoiceModel.findOneAndUpdate(
      {
        transactionReference: context.transactionReference,
        purpose: context.purpose,
        alegraInvoiceId: "0",
      },
      {
        $set: {
          userId: context.userId,
          transactionReference: context.transactionReference,
          purpose: context.purpose,
          alegraInvoiceId: "0",
          alegraContactId: "0",
          amount: context.amount,
          description: context.description,
          paymentMethod: context.paymentMethod ?? null,
          itemsSnapshot: context.items ?? null,
          status: "FAILED",
          errorMessage: sanitizeForLog(errorMessage).slice(0, 500),
        },
      },
      { upsert: true, returnDocument: "after" },
    );

    if (!updated) {
      return;
    }

    await notificationsService.create({
      userId: context.userId,
      type: NotificationType.INVOICE_FAILED,
      title: "Inconveniente con factura electrónica",
      message:
        "Hubo un inconveniente generando tu factura electrónica. Nuestro equipo la emitirá manualmente. No afecta tu pago.",
      priority: NotificationPriority.LOW,
      metadata: {
        transactionReference: context.transactionReference,
        purpose: context.purpose,
      },
      relatedReference: context.transactionReference,
      notifyCategory: "Membresia y pagos",
    });
  } catch {
    logger.error(
      `Failed to record failed invoice for ref=${maskReference(context.transactionReference)}`,
    );
  }
}
