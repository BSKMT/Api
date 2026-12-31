import { Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Model } from "mongoose";
import { MembershipTransactionDocument } from "./schemas/membership-transaction.schema";
import { UsersService } from "../users/users.service";
import { NotificationsService } from "../notifications/notifications.service";
import { maskReference } from "../common/utils/log-redact.util";
import { KvCacheService } from "../kv/kv-cache.service";
import type { EnvironmentConfig } from "../config/config.interface";
import type { SecurityAuditService } from "../common/audit/security-audit.service";
import {
  reapplyRevertedCreditIfNeeded,
  revertCreditIfUsed,
} from "./membership-credit-apply.helpers";
import type { AlegraService } from "../alegra/alegra.service";
import { sendRejectionNotification } from "./membership-sync.helpers";
import {
  buildBoldWebhookEventRecord,
  canTransitionBoldStatus,
  isBoldAmountOrCurrencyMismatch,
  recordBoldVoidedAudit,
} from "../payments/bold.helpers";
import type { ParsedMembershipWebhook } from "./membership-webhook-parser.helpers";

export interface WebhookHandlerDeps {
  configService: ConfigService<EnvironmentConfig>;
  transactionModel: Model<MembershipTransactionDocument>;
  usersService: UsersService;
  notificationsService: NotificationsService;
  alegraService?: AlegraService;
  kvCache?: KvCacheService;
  auditService?: SecurityAuditService;
  logger: Logger;
  processApprovedPayment: (t: MembershipTransactionDocument) => Promise<void>;
}

export function isDuplicateWebhook(
  transaction: MembershipTransactionDocument,
  notificationId: string | undefined,
  paymentId?: string,
  eventType?: string,
): boolean {
  if (notificationId !== undefined) {
    const matchedByNotif = transaction.webhookEvents.some(
      (e) =>
        typeof e["notificationId"] === "string" &&
        e["notificationId"] === notificationId,
    );
    if (matchedByNotif) return true;
  }
  if (paymentId && eventType) {
    return transaction.webhookEvents.some(
      (e) =>
        typeof e["paymentId"] === "string" &&
        e["paymentId"] === paymentId &&
        typeof e["type"] === "string" &&
        e["type"] === eventType,
    );
  }
  return false;
}

export function recordWebhookEvent(
  transaction: MembershipTransactionDocument,
  event: Record<string, unknown>,
  parsed: ParsedMembershipWebhook,
): void {
  transaction.webhookEvents.push({
    notificationId: parsed.notificationId ?? "UNKNOWN",
    paymentId: parsed.paymentId ?? "UNKNOWN",
    type: parsed.eventType ?? "UNKNOWN",
    receivedAt: new Date(),
    data: event,
  });
  if (parsed.paymentId && !transaction.boldPaymentId) {
    transaction.boldPaymentId = parsed.paymentId;
  }
}

export function isAmountMismatch(
  logger: Logger,
  transaction: MembershipTransactionDocument,
  parsed: ParsedMembershipWebhook,
  statusFromEvent: string | null,
): boolean {
  if (statusFromEvent !== "APPROVED") return false;
  return isBoldAmountOrCurrencyMismatch(
    logger,
    parsed.referenceId ?? transaction.reference,
    transaction.amount,
    parsed.amount,
    parsed.currency,
    "membership webhook",
  );
}

export function applyWebhookStatusUpdate(
  logger: Logger,
  transaction: MembershipTransactionDocument,
  status: string,
  parsed: ParsedMembershipWebhook,
): boolean {
  if (!canTransitionBoldStatus(transaction.status, status)) {
    logger.warn(
      `Ignoring ${status} for ${transaction.status} membership transaction ${maskReference(transaction.reference)}`,
    );
    return false;
  }

  if (status === "APPROVED") {
    transaction.status = "APPROVED";
    transaction.paidAt = new Date();
    if (parsed.paymentMethod) transaction.paymentMethod = parsed.paymentMethod;
    if (parsed.payerEmail) transaction.payerEmail = parsed.payerEmail;
  } else {
    transaction.status = status;
  }
  return true;
}

export async function isSeenInWebhookKv(
  deps: WebhookHandlerDeps,
  parsed: ParsedMembershipWebhook,
): Promise<boolean> {
  if (!parsed.notificationId || !parsed.referenceId || !deps.kvCache) {
    return false;
  }
  const kvSeen = await deps.kvCache.get<number>(
    `webhook:seen:${parsed.referenceId}:${parsed.notificationId}`,
    true,
  );
  if (kvSeen !== null) {
    deps.logger.log(
      `KV screener: duplicate membership webhook skipped: ${parsed.notificationId}, ${maskReference(parsed.referenceId)}`,
    );
    return true;
  }
  return false;
}

export async function markSeenInWebhookKv(
  deps: WebhookHandlerDeps,
  parsed: ParsedMembershipWebhook,
): Promise<void> {
  if (!parsed.notificationId || !parsed.referenceId || !deps.kvCache) return;
  await deps.kvCache
    .set(
      `webhook:seen:${parsed.referenceId}:${parsed.notificationId}`,
      1,
      7 * 24 * 60 * 60,
      true,
    )
    .catch(() => {});
}

export async function dispatchWebhookOutcome(
  deps: WebhookHandlerDeps,
  transaction: MembershipTransactionDocument,
  previousStatus: string,
  statusFromEvent: string | null,
  didChange: boolean,
): Promise<void> {
  if (!didChange || !statusFromEvent) return;
  if (previousStatus === "APPROVED" && statusFromEvent === "VOIDED") {
    deps.logger.warn(
      `CRITICAL FINANCIAL EVENT: Approved membership payment ${maskReference(transaction.reference)} was VOIDED by Bold webhook`,
    );
    recordBoldVoidedAudit(
      deps.auditService,
      "/api/membership/webhook",
      transaction.reference,
      transaction.amount,
      "webhook",
    );
    return;
  }
  if (statusFromEvent === "APPROVED") {
    await deps.processApprovedPayment(transaction);
    return;
  }
  if (statusFromEvent === "REJECTED" || statusFromEvent === "FAILED") {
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
      statusFromEvent,
    );
  }
}

export async function appendMembershipAuditWebhookEvent(
  transactionModel: Model<MembershipTransactionDocument>,
  transaction: MembershipTransactionDocument,
  parsed: ParsedMembershipWebhook,
  webhookEvent: ReturnType<typeof buildBoldWebhookEventRecord>,
  dedupFilter: Record<string, unknown>,
): Promise<void> {
  const update: Record<string, unknown> = {
    $push: { webhookEvents: webhookEvent },
  };
  if (parsed.paymentId && !transaction.boldPaymentId) {
    update.$set = { boldPaymentId: parsed.paymentId };
  }
  await transactionModel.findOneAndUpdate(
    { _id: transaction._id, ...dedupFilter },
    update,
    { returnDocument: "after" },
  );
}

export function buildMembershipTransitionSetFields(
  transaction: MembershipTransactionDocument,
  parsed: ParsedMembershipWebhook,
  statusFromEvent: string,
): Record<string, unknown> {
  const setFields: Record<string, unknown> = { status: statusFromEvent };
  if (parsed.paymentId) {
    if (statusFromEvent === "APPROVED" || !transaction.boldPaymentId) {
      setFields.boldPaymentId = parsed.paymentId;
    }
  }
  if (statusFromEvent === "APPROVED") {
    setFields.paidAt = new Date();
    if (parsed.paymentMethod) setFields.paymentMethod = parsed.paymentMethod;
    if (parsed.payerEmail) setFields.payerEmail = parsed.payerEmail;
  }
  return setFields;
}

export async function checkMembershipCreditBlockedOnApproval(
  deps: WebhookHandlerDeps,
  transaction: MembershipTransactionDocument,
  statusFromEvent: string,
): Promise<boolean> {
  if (
    statusFromEvent !== "APPROVED" ||
    transaction.creditUsedAmount <= 0 ||
    !transaction.creditReverted
  ) {
    return false;
  }
  const reapplied = await reapplyRevertedCreditIfNeeded(
    {
      usersService: deps.usersService,
      transactionModel: deps.transactionModel,
      logger: deps.logger,
    },
    transaction,
  );
  return !reapplied;
}
