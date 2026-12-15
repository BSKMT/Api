import { Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Model } from "mongoose";
import { MembershipTransactionDocument } from "./schemas/membership-transaction.schema";
import { UsersService } from "../users/users.service";
import { NotificationsService } from "../notifications/notifications.service";
import {
  NotificationType,
  NotificationPriority,
} from "../notifications/schemas/notification.schema";
import type { EnvironmentConfig } from "../config/config.interface";
import type { SecurityAuditService } from "../common/audit/security-audit.service";
import { maskReference } from "../common/utils/log-redact.util";
import {
  handleUnavailableCreditOnApprovedRetry,
  reapplyRevertedCreditIfNeeded,
  revertCreditIfUsed,
} from "./membership-credit-apply.helpers";
import type { AlegraService } from "../alegra/alegra.service";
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
} from "../payments/bold.helpers";

const BOLD_SYNC_MIN_INTERVAL_MS = 10_000;

export interface MembershipSyncDeps {
  configService: ConfigService<EnvironmentConfig>;
  transactionModel: Model<MembershipTransactionDocument>;
  usersService: UsersService;
  notificationsService: NotificationsService;
  alegraService?: AlegraService;
  auditService?: SecurityAuditService;
  logger: Logger;
  processApprovedPayment: (t: MembershipTransactionDocument) => Promise<void>;
}

export function isBoldSyncRateLimited(
  transaction: MembershipTransactionDocument,
): boolean {
  const now = new Date();
  const minIntervalMs = 10_000;
  return (
    !!transaction.lastBoldSyncAt &&
    now.getTime() - new Date(transaction.lastBoldSyncAt).getTime() <
      minIntervalMs
  );
}

export function mapBoldVoucherStatus(boldStatus: string): string | null {
  return mapBoldVoucherStatusShared(boldStatus);
}

export function isVoucherAmountMismatch(
  logger: Logger,
  transaction: MembershipTransactionDocument,
  body: Record<string, unknown>,
): boolean {
  return isBoldVoucherMismatch(
    logger,
    transaction.reference,
    transaction.amount,
    body,
  );
}

function buildApprovedMembershipVoucherFields(
  _transaction: MembershipTransactionDocument,
  body: Record<string, unknown>,
): Record<string, unknown> {
  const fields: Record<string, unknown> = { paidAt: new Date() };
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
  transaction: MembershipTransactionDocument,
  body: Record<string, unknown>,
): void {
  Object.assign(
    transaction,
    buildApprovedMembershipVoucherFields(transaction, body),
  );
}

export async function sendRejectionNotification(
  notificationsService: NotificationsService,
  transaction: MembershipTransactionDocument,
  mappedStatus: string,
): Promise<void> {
  const friendly =
    mappedStatus === "REJECTED"
      ? "Tu pago fue rechazado por la pasarela. Puedes intentarlo de nuevo."
      : "Ocurrió un fallo procesando tu pago. Revisa tu método de pago e intenta nuevamente.";
  await notificationsService.create({
    userId: transaction.userId,
    type: NotificationType.MEMBERSHIP_PAYMENT_REJECTED,
    title: "Pago de membresía rechazado",
    message: `${friendly} Referencia: ${transaction.reference}.`,
    priority: NotificationPriority.HIGH,
    metadata: {
      paymentPlan: transaction.paymentPlan,
      installmentNumber: transaction.installmentNumber,
      installmentTotal: transaction.installmentTotal,
      status: mappedStatus,
    },
    relatedReference: transaction.reference,
    notifyCategory: "Membresia y pagos",
  });
}

function resolveMembershipVoucherTarget(
  deps: MembershipSyncDeps,
  transaction: MembershipTransactionDocument,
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
  if (!mappedStatus) return null;

  const recoveringExpiredVoid =
    mappedStatus === "APPROVED" &&
    isLocallyExpiredVoidedTransaction(transaction);
  if (
    !recoveringExpiredVoid &&
    !canTransitionBoldStatus(transaction.status, mappedStatus)
  ) {
    deps.logger.warn(
      `Bold sync: ignoring ${mappedStatus} for ${transaction.status} membership ref ${maskReference(transaction.reference)}`,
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

async function dispatchMembershipVoucherOutcome(
  deps: MembershipSyncDeps,
  transaction: MembershipTransactionDocument,
  previousStatus: string,
  mappedStatus: string,
): Promise<void> {
  if (previousStatus === "APPROVED" && mappedStatus === "VOIDED") {
    deps.logger.warn(
      `CRITICAL FINANCIAL EVENT: Approved membership payment ${maskReference(transaction.reference)} was VOIDED in Bold voucher sync`,
    );
    recordBoldVoidedAudit(
      deps.auditService,
      "/api/membership/payment",
      transaction.reference,
      transaction.amount,
      "voucher_sync",
    );
    return;
  }

  if (mappedStatus === "APPROVED") {
    await deps.processApprovedPayment(transaction);
    return;
  }

  if (mappedStatus === "REJECTED" || mappedStatus === "FAILED") {
    await revertCreditIfUsed(
      {
        usersService: deps.usersService,
        transactionModel: deps.transactionModel,
        logger: deps.logger,
      },
      transaction,
    );
    await sendRejectionNotification(
      deps.notificationsService,
      transaction,
      mappedStatus,
    );
  }
}

export async function applyBoldVoucherBody(
  deps: MembershipSyncDeps,
  transaction: MembershipTransactionDocument,
  body: Record<string, unknown>,
): Promise<void> {
  const resolved = resolveMembershipVoucherTarget(deps, transaction, body);
  if (!resolved) return;

  const { mappedStatus, recoveringExpiredVoid } = resolved;
  const allowedPredecessors = getAllowedPredecessorBoldStatuses(mappedStatus);
  if (allowedPredecessors.length === 0) return;

  let creditBlocked = false;
  if (mappedStatus === "APPROVED") {
    const reapplied = await reapplyRevertedCreditIfNeeded(
      {
        usersService: deps.usersService,
        transactionModel: deps.transactionModel,
        logger: deps.logger,
      },
      transaction,
    );
    creditBlocked = !reapplied;
  }

  const filter = buildBoldStatusTransitionFilter(
    transaction._id,
    allowedPredecessors,
    recoveringExpiredVoid,
  );
  const setFields: Record<string, unknown> = { status: mappedStatus };
  if (mappedStatus === "APPROVED") {
    Object.assign(
      setFields,
      buildApprovedMembershipVoucherFields(transaction, body),
    );
  }
  if (creditBlocked) {
    setFields.benefitGranted = true;
  }

  const prior = await deps.transactionModel.findOneAndUpdate(
    filter,
    { $set: setFields },
    { returnDocument: "before" },
  );
  if (!prior) {
    deps.logger.warn(
      `Bold sync: atomic transition skipped for ${mappedStatus} on membership ref ${maskReference(transaction.reference)}`,
    );
    return;
  }

  Object.assign(transaction, setFields);
  deps.logger.log(
    `Bold sync: updating membership ${maskReference(transaction.reference)} from ${prior.status} to ${mappedStatus}`,
  );
  if (creditBlocked) {
    await handleUnavailableCreditOnApprovedRetry(
      {
        auditService: deps.auditService,
        notificationsService: deps.notificationsService,
        alegraService: deps.alegraService,
        logger: deps.logger,
      },
      transaction,
      "/api/membership/payment",
    );
    return;
  }
  await dispatchMembershipVoucherOutcome(
    deps,
    transaction,
    prior.status,
    mappedStatus,
  );
}

export async function syncWithBold(
  deps: MembershipSyncDeps,
  transaction: MembershipTransactionDocument,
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
