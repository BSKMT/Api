import { Logger } from "@nestjs/common";
import { Model } from "mongoose";
import type { AlegraInvoiceDocument } from "./schemas/alegra-invoice.schema";
import type {
  AlegraBillingContext,
  CreatedInvoiceData,
  ResolvedAlegraContact,
} from "./alegra.interfaces";
import type { NotificationsService } from "../notifications/notifications.service";
import { maskReference, sanitizeForLog } from "../common/utils/log-redact.util";
import {
  isInvoiceStamped,
  recordFailedInvoice,
  resolveStampStatus,
  saveApprovedInvoice,
} from "./alegra-payment-persistence.helpers";

export {
  claimInvoiceProcessingLock,
  hasExistingIssuedInvoice,
  type SaveApprovedInvoiceParams,
} from "./alegra-payment-persistence.helpers";
export { recordFailedInvoice, saveApprovedInvoice };

export interface ApprovedPaymentFlowOperations {
  ensureContactFn: (userId: string) => Promise<ResolvedAlegraContact | null>;
  createInvoiceFn: (
    context: AlegraBillingContext,
    contactId: string,
  ) => Promise<CreatedInvoiceData | null>;
  createInvoiceDetailedFn?: (
    context: AlegraBillingContext,
    contactId: string,
  ) => Promise<{ data: CreatedInvoiceData | null; errorCode: string | null }>;
  createPaymentFn: (
    invoiceId: string,
    amount: number,
    paymentMethod?: string | null,
  ) => Promise<string | null>;
  emailInvoiceFn: (
    invoiceId: string,
    recipientEmail?: string | null,
  ) => Promise<boolean>;
}

export interface RetryFailedInvoiceOutcome {
  status: "not_eligible" | "succeeded" | "failed";
  errorMessage: string | null;
}

export async function executeApprovedPaymentFlow(
  context: AlegraBillingContext,
  ops: ApprovedPaymentFlowOperations,
  invoiceModel: Model<AlegraInvoiceDocument>,
  notificationsService: NotificationsService,
  logger: Logger,
): Promise<boolean> {
  const {
    ensureContactFn,
    createInvoiceFn,
    createInvoiceDetailedFn,
    createPaymentFn,
    emailInvoiceFn,
  } = ops;
  try {
    const contact = await ensureContactFn(context.userId);
    if (!contact?.contactId) {
      await recordFailedInvoice(
        invoiceModel,
        notificationsService,
        context,
        "Failed to create/find contact",
        logger,
      );
      return false;
    }

    let invoiceData: CreatedInvoiceData | null = null;
    let createErrorCode: string | null = null;
    if (createInvoiceDetailedFn) {
      const detailed = await createInvoiceDetailedFn(
        context,
        contact.contactId,
      );
      invoiceData = detailed.data;
      createErrorCode = detailed.errorCode;
    } else {
      invoiceData = await createInvoiceFn(context, contact.contactId);
    }

    if (!invoiceData) {
      await recordFailedInvoice(
        invoiceModel,
        notificationsService,
        context,
        createErrorCode ?? "Failed to create invoice",
        logger,
      );
      return false;
    }

    // Persist the real DIAN alegraInvoiceId immediately before secondary calls
    // (payment registration / email) so any downstream failure cannot leave
    // alegraInvoiceId === "0" and trigger a duplicate DIAN invoice on retry.
    const initiallyStamped = isInvoiceStamped(invoiceData);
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
          alegraContactId: contact.contactId,
          stamped: initiallyStamped,
          stampStatus: resolveStampStatus(invoiceData, initiallyStamped),
          cufe: invoiceData.cufe,
          description: context.description,
          paymentMethod: context.paymentMethod ?? null,
          itemsSnapshot: context.items ?? null,
          amount: context.amount,
          status: initiallyStamped ? "STAMPED" : "CREATED",
          stampedAt: initiallyStamped ? new Date() : null,
          errorMessage: null,
        },
      },
      { upsert: true, returnDocument: "after" },
    );

    let paymentId: string | null = null;
    if (context.amount > 0) {
      paymentId = await createPaymentFn(
        invoiceData.invoiceId,
        context.amount,
        context.paymentMethod,
      );
    }

    const recipientEmail = context.customerEmail ?? contact.email;
    const emailed = await emailInvoiceFn(invoiceData.invoiceId, recipientEmail);

    await saveApprovedInvoice(invoiceModel, notificationsService, logger, {
      context,
      invoiceData,
      contactId: contact.contactId,
      paymentId,
      emailed,
    });
    return true;
  } catch (err: unknown) {
    const errMsg = err instanceof Error ? err.message : String(err);
    logger.error(
      `Alegra invoicing failed for ref=${maskReference(context.transactionReference)}: ${sanitizeForLog(errMsg)}`,
    );
    await recordFailedInvoice(
      invoiceModel,
      notificationsService,
      context,
      errMsg,
      logger,
    );
    return false;
  }
}

function buildRetryContext(
  existing: AlegraInvoiceDocument,
  transactionReference: string,
  purpose: string,
): AlegraBillingContext {
  return {
    userId: existing.userId,
    transactionReference,
    purpose,
    amount: existing.amount,
    description: existing.description ?? `BSKMT — Ref: ${transactionReference}`,
    paymentMethod: existing.paymentMethod ?? undefined,
    items: existing.itemsSnapshot ?? undefined,
  };
}

export async function executeRetryFailedInvoiceDetailed(
  invoiceModel: Model<AlegraInvoiceDocument>,
  processPaymentFn: (context: AlegraBillingContext) => Promise<unknown>,
  transactionReference: string,
  purpose: string,
  logger: Logger,
): Promise<RetryFailedInvoiceOutcome> {
  const existing = await invoiceModel.findOne({
    transactionReference,
    purpose,
  });
  if (existing?.status !== "FAILED" || existing.alegraInvoiceId !== "0") {
    return { status: "not_eligible", errorMessage: null };
  }

  logger.log(
    `Retrying failed Alegra invoice: ref=${maskReference(transactionReference)} purpose=${purpose}`,
  );

  await processPaymentFn(
    buildRetryContext(existing, transactionReference, purpose),
  );

  const refreshed = await invoiceModel.findOne({
    transactionReference,
    purpose,
  });
  if (
    !refreshed ||
    refreshed.status === "FAILED" ||
    refreshed.alegraInvoiceId === "0"
  ) {
    return {
      status: "failed",
      errorMessage: refreshed?.errorMessage ?? "Failed to create invoice",
    };
  }

  return { status: "succeeded", errorMessage: null };
}

export async function executeRetryFailedInvoice(
  invoiceModel: Model<AlegraInvoiceDocument>,
  processPaymentFn: (context: AlegraBillingContext) => Promise<unknown>,
  transactionReference: string,
  purpose: string,
  logger: Logger,
): Promise<boolean> {
  const existing = await invoiceModel.findOne({
    transactionReference,
    purpose,
  });
  if (existing?.status !== "FAILED" || existing.alegraInvoiceId !== "0") {
    return false;
  }

  logger.log(
    `Retrying failed Alegra invoice: ref=${maskReference(transactionReference)} purpose=${purpose}`,
  );

  await processPaymentFn(
    buildRetryContext(existing, transactionReference, purpose),
  );
  return true;
}
