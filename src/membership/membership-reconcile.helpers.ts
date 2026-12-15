import { Logger } from "@nestjs/common";
import { Model } from "mongoose";
import type { MembershipTransactionDocument } from "./schemas/membership-transaction.schema";
import type { UsersService } from "../users/users.service";
import type { AlegraService } from "../alegra/alegra.service";
import type { AlegraInvoiceDocument } from "../alegra/schemas/alegra-invoice.schema";
import type { NotificationsService } from "../notifications/notifications.service";
import type { SecurityAuditService } from "../common/audit/security-audit.service";
import { maskReference, sanitizeForLog } from "../common/utils/log-redact.util";
import {
  extractApprovedBoldWebhookPayload,
  isBoldAmountOrCurrencyMismatch,
} from "../payments/bold.helpers";
import { isInvoiceEligibleForReconcile } from "../payments/payments-reconcile.helpers";
import {
  handleUnavailableCreditOnApprovedRetry,
  reapplyRevertedCreditIfNeeded,
} from "./membership-credit-apply.helpers";
import { processAlegraInvoicingHelper } from "./membership-invoicing.helpers";

const RECONCILE_LOOKBACK_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_CANDIDATES = 50;
const MAX_INVOICES_PER_RUN = 5;

export interface ReconcileMembershipDeps {
  transactionModel: Model<MembershipTransactionDocument>;
  usersService: UsersService;
  notificationsService?: NotificationsService;
  auditService?: SecurityAuditService;
  alegraService: AlegraService;
  logger: Logger;
  processApprovedPayment: (t: MembershipTransactionDocument) => Promise<void>;
}

export interface ReconcileMembershipResult {
  recoveredWebhooks: number;
  recoveredBenefits: number;
  invoicedMissing: number;
}

async function recoverSingleDroppedMembershipWebhook(
  deps: ReconcileMembershipDeps,
  tx: MembershipTransactionDocument,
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
      "membership reconcile",
    )
  ) {
    return false;
  }

  let creditBlocked = false;
  if (tx.creditUsedAmount > 0 && tx.creditReverted) {
    const reapplied = await reapplyRevertedCreditIfNeeded(
      {
        usersService: deps.usersService,
        transactionModel: deps.transactionModel,
        logger: deps.logger,
      },
      tx,
    );
    creditBlocked = !reapplied;
  }

  const setFields: Record<string, unknown> = {
    status: "APPROVED",
    paidAt: tx.paidAt ?? new Date(),
  };
  if (approved.parsed.paymentId) {
    setFields.boldPaymentId = approved.parsed.paymentId;
  }
  if (approved.parsed.paymentMethod) {
    setFields.paymentMethod = approved.parsed.paymentMethod;
  }
  if (approved.parsed.payerEmail) {
    setFields.payerEmail = approved.parsed.payerEmail;
  }
  if (creditBlocked) {
    setFields.benefitGranted = true;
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

  deps.logger.warn(
    `Reconcile: recovered dropped membership SALE_APPROVED for ref=${maskReference(updated.reference)} (prev=${tx.status})`,
  );
  if (creditBlocked) {
    await handleUnavailableCreditOnApprovedRetry(
      {
        auditService: deps.auditService,
        notificationsService: deps.notificationsService,
        alegraService: deps.alegraService,
        logger: deps.logger,
      },
      updated,
      "/api/payments/internal/cron/reconcile-invoicing",
    );
  } else {
    await deps.processApprovedPayment(updated);
  }
  return true;
}

async function recoverDroppedMembershipWebhooks(
  deps: ReconcileMembershipDeps,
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
    .limit(MAX_CANDIDATES);

  let recovered = 0;
  for (const tx of candidates) {
    if (await recoverSingleDroppedMembershipWebhook(deps, tx)) {
      recovered++;
    }
  }
  return recovered;
}

async function recoverUnlinkedMembershipTransactions(
  deps: ReconcileMembershipDeps,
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
    await deps.processApprovedPayment(tx);
    recovered++;
  }
  return recovered;
}

async function reconcileMissingMembershipInvoices(
  deps: ReconcileMembershipDeps,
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
    .limit(MAX_CANDIDATES);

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
    const record = byKey.get(`${tx.reference}:membership`);
    if (!isInvoiceEligibleForReconcile(record, nowMs)) continue;

    try {
      await processAlegraInvoicingHelper(
        { alegraService: deps.alegraService, logger: deps.logger },
        tx,
      );
      invoiced++;
    } catch (err: unknown) {
      deps.logger.warn(
        `Reconcile: membership Alegra invoicing failed for ref=${maskReference(tx.reference)}: ${sanitizeForLog(err instanceof Error ? err.message : String(err))}`,
      );
    }
  }
  return invoiced;
}

export async function reconcileMembershipPaymentsHelper(
  deps: ReconcileMembershipDeps,
  now: Date = new Date(),
): Promise<ReconcileMembershipResult> {
  const cutoffDate = new Date(now.getTime() - RECONCILE_LOOKBACK_MS);

  const recoveredWebhooks = await recoverDroppedMembershipWebhooks(
    deps,
    cutoffDate,
  );
  const recoveredBenefits = await recoverUnlinkedMembershipTransactions(
    deps,
    cutoffDate,
  );
  const invoicedMissing = await reconcileMissingMembershipInvoices(
    deps,
    cutoffDate,
    now.getTime(),
  );

  return { recoveredWebhooks, recoveredBenefits, invoicedMissing };
}
