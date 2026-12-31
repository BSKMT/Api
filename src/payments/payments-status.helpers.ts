import { Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Model } from "mongoose";
import { TransactionDocument } from "./schemas/transaction.schema";
import { KvCacheService } from "../kv/kv-cache.service";
import type { EnvironmentConfig } from "../config/config.interface";
import type { SecurityAuditService } from "../common/audit/security-audit.service";
import { maskReference } from "../common/utils/log-redact.util";
import {
  type ParsedBoldWebhookEvent,
  verifyBoldWebhookSignature,
  parseBoldWebhookEvent,
  findWebhookTransactionDetailed,
  markPaymentWebhookSeen,
  mapBoldStatus,
  isAmountMismatch,
} from "./payments-webhook.helpers";
import {
  buildBoldWebhookDedupFilter,
  buildBoldWebhookEventRecord,
  getAllowedPredecessorBoldStatuses,
  isLocallyExpiredVoidedTransaction,
  parseBoldWebhookJson,
  recordBoldVoidedAudit,
} from "./bold.helpers";

export { getTransactionStatusHelper } from "./payments-status-query.helpers";

export interface PaymentStatusDeps {
  transactionModel: Model<TransactionDocument>;
  configService: ConfigService<EnvironmentConfig>;
  kvCache: KvCacheService;
  logger: Logger;
  auditService?: SecurityAuditService;
  linkPaymentByPurpose: (transaction: TransactionDocument) => Promise<boolean>;
  processAlegraInvoicing: (transaction: TransactionDocument) => Promise<void>;
  delegateMembershipWebhook?: (
    event: Record<string, unknown>,
    parsed: ParsedBoldWebhookEvent,
  ) => Promise<boolean>;
  getMembershipPayment?: (
    userId: string,
    reference: string,
  ) => Promise<Record<string, unknown>>;
}

async function handleNotFoundWebhook(
  deps: PaymentStatusDeps,
  event: Record<string, unknown>,
  parsed: ParsedBoldWebhookEvent,
): Promise<void> {
  if (deps.delegateMembershipWebhook) {
    const handledByMembership = await deps.delegateMembershipWebhook(
      event,
      parsed,
    );
    if (handledByMembership) {
      return;
    }
  }
  deps.logger.warn(
    `Webhook received for unknown reference: ${maskReference(parsed.referenceId ?? "UNKNOWN")}`,
  );
}

async function applyPostStatusChangeEffects(
  deps: PaymentStatusDeps,
  transaction: TransactionDocument,
  previousStatus: string,
  statusFromEvent: string | null,
): Promise<void> {
  if (previousStatus === "APPROVED" && statusFromEvent === "VOIDED") {
    deps.logger.warn(
      `CRITICAL FINANCIAL EVENT: Approved payment ${maskReference(transaction.reference)} was VOIDED by Bold webhook`,
    );
    recordBoldVoidedAudit(
      deps.auditService,
      "/api/payments/webhook",
      transaction.reference,
      transaction.amount,
      "webhook",
    );
    return;
  }

  if (statusFromEvent !== "APPROVED") {
    return;
  }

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
      `Proceeding with Alegra DIAN invoicing despite link failure for approved payment ref=${maskReference(transaction.reference)}`,
    );
  }
  await deps.processAlegraInvoicing(transaction);
}

async function appendAuditWebhookEvent(
  transactionModel: Model<TransactionDocument>,
  transaction: TransactionDocument,
  parsed: ParsedBoldWebhookEvent,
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

function buildWebhookTransitionSetFields(
  transaction: TransactionDocument,
  parsed: ParsedBoldWebhookEvent,
  statusFromEvent: string,
): Record<string, unknown> {
  const setFields: Record<string, unknown> = { status: statusFromEvent };
  if (parsed.paymentId) {
    if (statusFromEvent === "APPROVED" || !transaction.boldPaymentId) {
      setFields.boldPaymentId = parsed.paymentId;
    }
  }
  if (statusFromEvent === "APPROVED") {
    if (parsed.paymentMethod) setFields.paymentMethod = parsed.paymentMethod;
    if (parsed.payerEmail) setFields.payerEmail = parsed.payerEmail;
  }
  return setFields;
}

export async function handleWebhookHelper(
  deps: PaymentStatusDeps,
  rawBody: Buffer,
  signature: string,
): Promise<void> {
  verifyBoldWebhookSignature(
    deps.configService,
    deps.logger,
    rawBody,
    signature,
    deps.auditService,
  );

  const event = parseBoldWebhookJson(rawBody);
  const parsed = parseBoldWebhookEvent(event);

  const lookup = await findWebhookTransactionDetailed(
    {
      kvCache: deps.kvCache,
      transactionModel: deps.transactionModel,
      logger: deps.logger,
    },
    parsed,
  );

  if (lookup.status === "not_found") {
    await handleNotFoundWebhook(deps, event, parsed);
    return;
  }

  if (lookup.status !== "found" || !lookup.transaction) {
    return;
  }

  const transaction = lookup.transaction;
  const webhookEvent = buildBoldWebhookEventRecord(event, parsed);
  const dedupFilter = buildBoldWebhookDedupFilter(parsed);
  const statusFromEvent = mapBoldStatus(parsed.eventType);

  if (isAmountMismatch(deps.logger, transaction, parsed, statusFromEvent)) {
    await appendAuditWebhookEvent(
      deps.transactionModel,
      transaction,
      parsed,
      webhookEvent,
      dedupFilter,
    );
    await markPaymentWebhookSeen(deps.kvCache, parsed);
    return;
  }

  const allowedPredecessors = statusFromEvent
    ? getAllowedPredecessorBoldStatuses(statusFromEvent)
    : [];

  if (!statusFromEvent || allowedPredecessors.length === 0) {
    await appendAuditWebhookEvent(
      deps.transactionModel,
      transaction,
      parsed,
      webhookEvent,
      dedupFilter,
    );
    await markPaymentWebhookSeen(deps.kvCache, parsed);
    deps.logger.log(
      `Audit-only or unhandled webhook event type: ${parsed.eventType} for ref ${maskReference(parsed.referenceId ?? transaction.reference)}`,
    );
    return;
  }

  const setFields = buildWebhookTransitionSetFields(
    transaction,
    parsed,
    statusFromEvent,
  );

  const recoveringExpiredVoid =
    statusFromEvent === "APPROVED" &&
    isLocallyExpiredVoidedTransaction(transaction);
  const transitionFilter: Record<string, unknown> = {
    _id: transaction._id,
    status: {
      $in: recoveringExpiredVoid
        ? [...allowedPredecessors, "VOIDED"]
        : allowedPredecessors,
    },
    ...dedupFilter,
  };
  if (recoveringExpiredVoid) {
    transitionFilter.benefitGranted = false;
    transitionFilter["webhookEvents.type"] = {
      $nin: ["VOID_APPROVED", "PAYMENT_VOIDED"],
    };
  }

  const prior = await deps.transactionModel.findOneAndUpdate(
    transitionFilter,
    {
      $set: setFields,
      $push: { webhookEvents: webhookEvent },
    },
    { returnDocument: "before" },
  );

  if (!prior) {
    await appendAuditWebhookEvent(
      deps.transactionModel,
      transaction,
      parsed,
      webhookEvent,
      dedupFilter,
    );
    await markPaymentWebhookSeen(deps.kvCache, parsed);
    deps.logger.warn(
      `Atomic transition skipped (duplicate or invalid predecessor) for ${statusFromEvent} on ref ${maskReference(parsed.referenceId ?? transaction.reference)}`,
    );
    return;
  }

  Object.assign(transaction, setFields);

  // L-05: Mark webhook seen in KV only AFTER DB persistence succeeds.
  await markPaymentWebhookSeen(deps.kvCache, parsed);
  await deps.kvCache
    .delete(`pay:status:${transaction.userId}:${transaction.reference}`, true)
    .catch(() => {});

  deps.logger.log(
    `Webhook processed: ${parsed.eventType} for ref ${maskReference(parsed.referenceId ?? transaction.reference)}`,
  );

  await applyPostStatusChangeEffects(
    deps,
    transaction,
    prior.status,
    statusFromEvent,
  );
}
