import { Logger } from "@nestjs/common";
import { Model } from "mongoose";
import type { TransactionDocument } from "./schemas/transaction.schema";
import type { AlegraService } from "../alegra/alegra.service";
import type { AlegraInvoiceDocument } from "../alegra/schemas/alegra-invoice.schema";
import type { KvCacheService } from "../kv/kv-cache.service";
import { ALEGRA_PROCESSING_STALE_MS } from "../alegra/alegra.constants";
import { maskReference, sanitizeForLog } from "../common/utils/log-redact.util";
import {
  extractApprovedBoldWebhookPayload,
  isBoldAmountOrCurrencyMismatch,
} from "./bold.helpers";

const RECONCILE_LOOKBACK_MS = 30 * 24 * 60 * 60 * 1000;
const FAILED_RETRY_COOLDOWN_MS = 15 * 60 * 1000;
const PLAN_LIMIT_RETRY_COOLDOWN_MS = 6 * 60 * 60 * 1000;
const MAX_CANDIDATES_PER_PHASE = 50;
const MAX_INVOICES_PER_RUN = 5;

export interface ReconcilePaymentsResult {
  recoveredWebhooks: number;
  recoveredBenefits: number;
  invoicedMissing: number;
  membership?: {
    recoveredWebhooks: number;
    recoveredBenefits: number;
    invoicedMissing: number;
  };
}

export interface ReconcilePaymentsDeps {
  transactionModel: Model<TransactionDocument>;
  alegraService: AlegraService;
  kvCache?: KvCacheService;
  logger: Logger;
  linkPaymentByPurpose: (transaction: TransactionDocument) => Promise<boolean>;
  processAlegraInvoicing: (transaction: TransactionDocument) => Promise<void>;
  reconcileMembership?: () => Promise<{
    recoveredWebhooks: number;
    recoveredBenefits: number;
    invoicedMissing: number;
  }>;
}

export function isInvoiceEligibleForReconcile(
  record: AlegraInvoiceDocument | undefined,
  nowMs: number,
): boolean {
  if (!record) return true;
  if (record.alegraInvoiceId !== "0" && record.status !== "FAILED") {
    return false;
  }
  const updatedMs = record.updatedAt ? new Date(record.updatedAt).getTime() : 0;
  if (record.status === "PROCESSING") {
    return nowMs - updatedMs >= ALEGRA_PROCESSING_STALE_MS;
  }
  if (record.status === "FAILED") {
    const isPlanLimit =
      Boolean(record.errorMessage?.includes("402")) ||
      Boolean(record.errorMessage?.includes("PLAN_LIMIT"));
    const cooldown = isPlanLimit
      ? PLAN_LIMIT_RETRY_COOLDOWN_MS
      : FAILED_RETRY_COOLDOWN_MS;
    return nowMs - updatedMs >= cooldown;
  }
  return false;
}

async function grantAndInvoiceTransaction(
  deps: ReconcilePaymentsDeps,
  transaction: TransactionDocument,
): Promise<boolean> {
  const claim = await deps.transactionModel.updateOne(
    { _id: transaction._id, benefitGranted: false },
    { $set: { benefitGranted: true } },
  );
  if (claim.modifiedCount === 0) {
    return false;
  }
  transaction.benefitGranted = true;
  const linked = await deps.linkPaymentByPurpose(transaction);
  if (!linked) {
    deps.logger.warn(
      `Reconcile: proceeding with Alegra DIAN invoicing despite link failure for ref=${maskReference(transaction.reference)}`,
    );
  }
  await deps.processAlegraInvoicing(transaction);
  return true;
}

async function recoverSingleDroppedWebhook(
  deps: ReconcilePaymentsDeps,
  tx: TransactionDocument,
): Promise<boolean> {
  const approved = extractApprovedBoldWebhookPayload(tx.webhookEvents);
  if (!approved) return false;
  if (
    approved.parsed.referenceId &&
    approved.parsed.referenceId !== tx.reference
  ) {
    return false;
  }
  if (
    isBoldAmountOrCurrencyMismatch(
      deps.logger,
      tx.reference,
      tx.amount,
      approved.parsed.amount,
      approved.parsed.currency,
      "reconcile",
    )
  ) {
    return false;
  }

  const setFields: Record<string, unknown> = { status: "APPROVED" };
  if (approved.parsed.paymentId) {
    setFields.boldPaymentId = approved.parsed.paymentId;
  }
  if (approved.parsed.paymentMethod) {
    setFields.paymentMethod = approved.parsed.paymentMethod;
  }
  if (approved.parsed.payerEmail) {
    setFields.payerEmail = approved.parsed.payerEmail;
  }

  const updated = await deps.transactionModel.findOneAndUpdate(
    {
      _id: tx._id,
      $or: [
        { status: { $in: ["PENDING", "PROCESSING", "REJECTED", "FAILED"] } },
        { status: "VOIDED", benefitGranted: false },
      ],
      $nor: [
        { "webhookEvents.type": "VOID_APPROVED" },
        { "webhookEvents.type": "PAYMENT_VOIDED" },
      ],
    },
    { $set: setFields },
    { returnDocument: "after" },
  );
  if (!updated) return false;

  if (deps.kvCache) {
    await deps.kvCache
      .delete(`pay:status:${updated.userId}:${updated.reference}`, true)
      .catch(() => {});
  }
  deps.logger.warn(
    `Reconcile: recovered dropped SALE_APPROVED for ref=${maskReference(updated.reference)} (prev=${tx.status})`,
  );
  await grantAndInvoiceTransaction(deps, updated);
  return true;
}

async function recoverDroppedApprovedWebhooks(
  deps: ReconcilePaymentsDeps,
  cutoffDate: Date,
): Promise<number> {
  const candidates = await deps.transactionModel
    .find({
      $or: [
        { status: { $in: ["PENDING", "PROCESSING", "REJECTED", "FAILED"] } },
        { status: "VOIDED", benefitGranted: false },
      ],
      createdAt: { $gte: cutoffDate },
      "webhookEvents.type": { $in: ["SALE_APPROVED", "PAYMENT_APPROVED"] },
      $nor: [
        { "webhookEvents.type": "VOID_APPROVED" },
        { "webhookEvents.type": "PAYMENT_VOIDED" },
      ],
    })
    .sort({ createdAt: -1 })
    .limit(MAX_CANDIDATES_PER_PHASE);

  let recovered = 0;
  for (const tx of candidates) {
    if (await recoverSingleDroppedWebhook(deps, tx)) {
      recovered++;
    }
  }
  return recovered;
}

async function recoverUnlinkedApprovedTransactions(
  deps: ReconcilePaymentsDeps,
  cutoffDate: Date,
): Promise<number> {
  const ungranted = await deps.transactionModel
    .find({
      status: "APPROVED",
      benefitGranted: false,
      createdAt: { $gte: cutoffDate },
    })
    .sort({ createdAt: -1 })
    .limit(MAX_INVOICES_PER_RUN);

  let recovered = 0;
  for (const tx of ungranted) {
    if (await grantAndInvoiceTransaction(deps, tx)) {
      recovered++;
    }
  }
  return recovered;
}

async function reconcileMissingAlegraInvoices(
  deps: ReconcilePaymentsDeps,
  cutoffDate: Date,
  nowMs: number,
): Promise<number> {
  if (!deps.alegraService.isAlegraEnabled()) {
    return 0;
  }

  const approvedPaid = await deps.transactionModel
    .find({
      status: "APPROVED",
      amount: { $gt: 0 },
      createdAt: { $gte: cutoffDate },
    })
    .sort({ createdAt: -1 })
    .limit(MAX_CANDIDATES_PER_PHASE);

  if (approvedPaid.length === 0) return 0;

  const existingRecords =
    await deps.alegraService.getInvoiceRecordsByReferences(
      approvedPaid.map((t) => t.reference),
    );
  const byKey = new Map<string, AlegraInvoiceDocument>(
    existingRecords.map((r) => [`${r.transactionReference}:${r.purpose}`, r]),
  );

  let invoiced = 0;
  for (const tx of approvedPaid) {
    if (invoiced >= MAX_INVOICES_PER_RUN) break;
    const record = byKey.get(`${tx.reference}:${tx.purpose}`);
    if (!isInvoiceEligibleForReconcile(record, nowMs)) continue;

    try {
      await deps.processAlegraInvoicing(tx);
      invoiced++;
    } catch (err: unknown) {
      deps.logger.warn(
        `Reconcile: Alegra invoicing attempt failed for ref=${maskReference(tx.reference)}: ${sanitizeForLog(err instanceof Error ? err.message : String(err))}`,
      );
    }
  }
  return invoiced;
}

export async function reconcilePaymentsAndInvoicingHelper(
  deps: ReconcilePaymentsDeps,
  now: Date = new Date(),
): Promise<ReconcilePaymentsResult> {
  const cutoffDate = new Date(now.getTime() - RECONCILE_LOOKBACK_MS);

  const recoveredWebhooks = await recoverDroppedApprovedWebhooks(
    deps,
    cutoffDate,
  );
  const recoveredBenefits = await recoverUnlinkedApprovedTransactions(
    deps,
    cutoffDate,
  );
  const invoicedMissing = await reconcileMissingAlegraInvoices(
    deps,
    cutoffDate,
    now.getTime(),
  );

  const membership = deps.reconcileMembership
    ? await deps.reconcileMembership()
    : undefined;

  if (
    recoveredWebhooks > 0 ||
    recoveredBenefits > 0 ||
    invoicedMissing > 0 ||
    (membership &&
      (membership.recoveredWebhooks > 0 ||
        membership.recoveredBenefits > 0 ||
        membership.invoicedMissing > 0))
  ) {
    deps.logger.log(
      `Payment/invoicing reconcile completed: webhooks=${recoveredWebhooks} benefits=${recoveredBenefits} invoices=${invoicedMissing}` +
        (membership
          ? ` membership=(w:${membership.recoveredWebhooks},b:${membership.recoveredBenefits},i:${membership.invoicedMissing})`
          : ""),
    );
  }

  return {
    recoveredWebhooks,
    recoveredBenefits,
    invoicedMissing,
    ...(membership ? { membership } : {}),
  };
}
