import { Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Model } from "mongoose";
import { TransactionDocument } from "./schemas/transaction.schema";
import type { EnvironmentConfig } from "../config/config.interface";
import type { KvCacheService } from "../kv/kv-cache.service";
import type { SecurityAuditService } from "../common/audit/security-audit.service";
import { maskReference } from "../common/utils/log-redact.util";
import {
  BOLD_SYNCABLE_STATUSES,
  buildBoldStatusTransitionFilter,
  canTransitionBoldStatus,
  fetchBoldPaymentVoucher,
  getAllowedPredecessorBoldStatuses,
  isBoldVoucherMismatch,
  isLocallyExpiredVoidedTransaction,
  mapBoldVoucherStatusShared,
  recordBoldVoidedAudit,
} from "./bold.helpers";

const BOLD_SYNC_MIN_INTERVAL_MS = 10_000;

export interface BoldSyncDeps {
  configService: ConfigService<EnvironmentConfig>;
  transactionModel: Model<TransactionDocument>;
  logger: Logger;
  kvCache?: KvCacheService;
  auditService?: SecurityAuditService;
  linkPaymentByPurpose: (transaction: TransactionDocument) => Promise<boolean>;
  processAlegraInvoicing: (transaction: TransactionDocument) => Promise<void>;
}

export function isBoldSyncRateLimited(
  transaction: TransactionDocument,
): boolean {
  const now = new Date();
  return (
    !!transaction.lastBoldSyncAt &&
    now.getTime() - new Date(transaction.lastBoldSyncAt).getTime() <
      BOLD_SYNC_MIN_INTERVAL_MS
  );
}

export function mapBoldVoucherStatus(boldStatus: string): string | null {
  return mapBoldVoucherStatusShared(boldStatus);
}

export function isVoucherAmountMismatch(
  logger: Logger,
  transaction: TransactionDocument,
  body: Record<string, unknown>,
): boolean {
  return isBoldVoucherMismatch(
    logger,
    transaction.reference,
    transaction.amount,
    body,
  );
}

function buildApprovedVoucherFields(
  _transaction: TransactionDocument,
  body: Record<string, unknown>,
): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  const paymentMethod = body["payment_method"] as string | undefined;
  const payerEmail = body["payer_email"] as string | undefined;
  const boldPaymentId = body["transaction_id"] as string | undefined;
  if (paymentMethod) fields.paymentMethod = paymentMethod;
  if (payerEmail) fields.payerEmail = payerEmail;
  if (boldPaymentId) {
    fields.boldPaymentId = boldPaymentId;
  }
  return fields;
}

export function applyApprovedVoucherFields(
  transaction: TransactionDocument,
  body: Record<string, unknown>,
): void {
  Object.assign(transaction, buildApprovedVoucherFields(transaction, body));
}

export async function grantSyncBenefit(
  deps: BoldSyncDeps,
  transaction: TransactionDocument,
): Promise<void> {
  if (transaction.benefitGranted) {
    return;
  }
  const claim = await deps.transactionModel.updateOne(
    { _id: transaction._id, benefitGranted: false },
    { $set: { benefitGranted: true } },
  );
  if (claim.modifiedCount === 0) {
    return;
  }
  transaction.benefitGranted = true;
  const linked = await deps.linkPaymentByPurpose(transaction);
  if (!linked) {
    deps.logger.warn(
      `Bold sync: proceeding with Alegra DIAN invoicing despite link failure for approved ref ${maskReference(transaction.reference)}`,
    );
  }
  await deps.processAlegraInvoicing(transaction);
}

async function dispatchPaymentVoucherOutcome(
  deps: BoldSyncDeps,
  transaction: TransactionDocument,
  previousStatus: string,
  mappedStatus: string,
): Promise<void> {
  if (deps.kvCache) {
    await deps.kvCache
      .delete(`pay:status:${transaction.userId}:${transaction.reference}`, true)
      .catch(() => {});
  }

  if (previousStatus === "APPROVED" && mappedStatus === "VOIDED") {
    deps.logger.warn(
      `CRITICAL FINANCIAL EVENT: Approved payment ${maskReference(transaction.reference)} was VOIDED in Bold voucher sync`,
    );
    recordBoldVoidedAudit(
      deps.auditService,
      "/api/payments/status",
      transaction.reference,
      transaction.amount,
      "voucher_sync",
    );
    return;
  }

  if (mappedStatus === "APPROVED") {
    await grantSyncBenefit(deps, transaction);
  }
}

function resolveVoucherTargetStatus(
  deps: BoldSyncDeps,
  transaction: TransactionDocument,
  body: Record<string, unknown>,
): { mappedStatus: string; recoveringExpiredVoid: boolean } | null {
  const boldStatus = body["payment_status"] as string | undefined;
  if (!boldStatus || boldStatus === "NO_TRANSACTION_FOUND") {
    deps.logger.log(
      `Bold sync: no transaction found yet for ref ${maskReference(transaction.reference)}`,
    );
    return null;
  }

  const mappedStatus = mapBoldVoucherStatus(boldStatus);
  if (!mappedStatus) {
    return null;
  }

  const recoveringExpiredVoid =
    mappedStatus === "APPROVED" &&
    isLocallyExpiredVoidedTransaction(transaction);
  if (
    !recoveringExpiredVoid &&
    !canTransitionBoldStatus(transaction.status, mappedStatus)
  ) {
    deps.logger.warn(
      `Bold sync: ignoring ${mappedStatus} for ${transaction.status} ref ${maskReference(transaction.reference)}`,
    );
    return null;
  }

  if (
    mappedStatus === "APPROVED" &&
    isVoucherAmountMismatch(deps.logger, transaction, body)
  ) {
    return null;
  }

  return { mappedStatus, recoveringExpiredVoid };
}

export async function applyBoldVoucherBody(
  deps: BoldSyncDeps,
  transaction: TransactionDocument,
  body: Record<string, unknown>,
): Promise<void> {
  const resolved = resolveVoucherTargetStatus(deps, transaction, body);
  if (!resolved) return;

  const { mappedStatus, recoveringExpiredVoid } = resolved;
  const allowedPredecessors = getAllowedPredecessorBoldStatuses(mappedStatus);
  if (allowedPredecessors.length === 0) return;

  const setFields: Record<string, unknown> = { status: mappedStatus };
  if (mappedStatus === "APPROVED") {
    Object.assign(setFields, buildApprovedVoucherFields(transaction, body));
  }

  const transitionFilter = buildBoldStatusTransitionFilter(
    transaction._id,
    allowedPredecessors,
    recoveringExpiredVoid,
  );
  const prior = await deps.transactionModel.findOneAndUpdate(
    transitionFilter,
    { $set: setFields },
    { returnDocument: "before" },
  );
  if (!prior) {
    deps.logger.warn(
      `Bold sync: atomic transition skipped for ${mappedStatus} on ref ${maskReference(transaction.reference)}`,
    );
    return;
  }

  Object.assign(transaction, setFields);
  deps.logger.log(
    `Bold sync: updating ${maskReference(transaction.reference)} from ${prior.status} to ${mappedStatus}`,
  );
  await dispatchPaymentVoucherOutcome(
    deps,
    transaction,
    prior.status,
    mappedStatus,
  );
}

export async function syncWithBoldHelper(
  deps: BoldSyncDeps,
  transaction: TransactionDocument,
): Promise<void> {
  if (isBoldSyncRateLimited(transaction)) {
    return;
  }

  const now = new Date();
  const cooldownCutoff = new Date(now.getTime() - BOLD_SYNC_MIN_INTERVAL_MS);
  const claimedSync = await deps.transactionModel.findOneAndUpdate(
    {
      _id: transaction._id,
      status: { $in: [...BOLD_SYNCABLE_STATUSES] },
      $or: [
        { lastBoldSyncAt: null },
        { lastBoldSyncAt: { $exists: false } },
        { lastBoldSyncAt: { $lt: cooldownCutoff } },
      ],
    },
    { $set: { lastBoldSyncAt: now } },
    { returnDocument: "after" },
  );
  if (!claimedSync) {
    return;
  }
  transaction.lastBoldSyncAt = now;

  const voucherResult = await fetchBoldPaymentVoucher(
    deps.configService,
    deps.logger,
    transaction.reference,
  );
  if (!voucherResult.ok || !voucherResult.body) {
    return;
  }

  await applyBoldVoucherBody(deps, transaction, voucherResult.body);
}
