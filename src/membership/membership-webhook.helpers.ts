import { Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { maskReference } from "../common/utils/log-redact.util";
import type { EnvironmentConfig } from "../config/config.interface";
import type { SecurityAuditService } from "../common/audit/security-audit.service";
import { handleUnavailableCreditOnApprovedRetry } from "./membership-credit-apply.helpers";
import {
  buildBoldStatusTransitionFilter,
  buildBoldWebhookDedupFilter,
  buildBoldWebhookEventRecord,
  getAllowedPredecessorBoldStatuses,
  isLocallyExpiredVoidedTransaction,
  parseBoldWebhookJson,
  verifyBoldWebhookSignatureShared,
} from "../payments/bold.helpers";
import {
  type ParsedMembershipWebhook,
  parseBoldWebhookEvent,
  mapBoldStatus,
} from "./membership-webhook-parser.helpers";
import {
  appendMembershipAuditWebhookEvent,
  buildMembershipTransitionSetFields,
  checkMembershipCreditBlockedOnApproval,
  dispatchWebhookOutcome,
  isAmountMismatch,
  isDuplicateWebhook,
  isSeenInWebhookKv,
  markSeenInWebhookKv,
  type WebhookHandlerDeps,
} from "./membership-webhook-state.helpers";

export {
  type ParsedMembershipWebhook,
  parseBoldAmount,
  parseBoldWebhookEvent,
  mapBoldStatus,
} from "./membership-webhook-parser.helpers";
export {
  type WebhookHandlerDeps,
  applyWebhookStatusUpdate,
  isAmountMismatch,
  isDuplicateWebhook,
  recordWebhookEvent,
} from "./membership-webhook-state.helpers";

export function verifyBoldWebhookSignature(
  configService: ConfigService<EnvironmentConfig>,
  logger: Logger,
  rawBody: Buffer,
  signature: string,
  auditService?: SecurityAuditService,
): void {
  verifyBoldWebhookSignatureShared(configService, logger, rawBody, signature, {
    auditService,
    path: "/api/membership/webhook",
  });
}

/**
 * Processes an already signature-verified Bold webhook against `membershiptransactions`.
 * Returns `true` if a matching membership transaction was found and handled, `false` otherwise.
 */
export async function processVerifiedMembershipWebhookHelper(
  deps: WebhookHandlerDeps,
  event: Record<string, unknown>,
  parsed: ParsedMembershipWebhook,
): Promise<boolean> {
  if (!parsed.referenceId) {
    return false;
  }

  if (await isSeenInWebhookKv(deps, parsed)) {
    return true;
  }

  const transaction = await deps.transactionModel.findOne({
    reference: parsed.referenceId,
  });
  if (!transaction) {
    return false;
  }

  if (
    isDuplicateWebhook(
      transaction,
      parsed.notificationId,
      parsed.paymentId,
      parsed.eventType,
    )
  ) {
    deps.logger.log(
      `Duplicate membership webhook ignored: ${parsed.notificationId ?? parsed.paymentId}, ${maskReference(parsed.referenceId)}`,
    );
    return true;
  }

  const webhookEvent = buildBoldWebhookEventRecord(event, parsed);
  const dedupFilter = buildBoldWebhookDedupFilter(parsed);
  const statusFromEvent = mapBoldStatus(parsed.eventType);

  if (isAmountMismatch(deps.logger, transaction, parsed, statusFromEvent)) {
    await appendMembershipAuditWebhookEvent(
      deps.transactionModel,
      transaction,
      parsed,
      webhookEvent,
      dedupFilter,
    );
    await markSeenInWebhookKv(deps, parsed);
    return true;
  }

  const allowedPredecessors = statusFromEvent
    ? getAllowedPredecessorBoldStatuses(statusFromEvent)
    : [];

  if (!statusFromEvent || allowedPredecessors.length === 0) {
    await appendMembershipAuditWebhookEvent(
      deps.transactionModel,
      transaction,
      parsed,
      webhookEvent,
      dedupFilter,
    );
    await markSeenInWebhookKv(deps, parsed);
    deps.logger.log(
      `Membership audit-only/unhandled webhook processed: ${parsed.eventType} for ${maskReference(parsed.referenceId)}`,
    );
    return true;
  }

  const creditBlocked = await checkMembershipCreditBlockedOnApproval(
    deps,
    transaction,
    statusFromEvent,
  );

  const recoveringExpiredVoid =
    statusFromEvent === "APPROVED" &&
    isLocallyExpiredVoidedTransaction(transaction);

  const transitionFilter: Record<string, unknown> = {
    ...buildBoldStatusTransitionFilter(
      transaction._id,
      allowedPredecessors,
      recoveringExpiredVoid,
    ),
    ...dedupFilter,
  };

  const setFields = buildMembershipTransitionSetFields(
    transaction,
    parsed,
    statusFromEvent,
  );
  if (creditBlocked) {
    // Hold benefitGranted=true so automatic activation cannot trigger without full credit value
    setFields.benefitGranted = true;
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
    await appendMembershipAuditWebhookEvent(
      deps.transactionModel,
      transaction,
      parsed,
      webhookEvent,
      dedupFilter,
    );
    await markSeenInWebhookKv(deps, parsed);
    deps.logger.warn(
      `Atomic membership transition skipped (duplicate, creditReverted, or invalid predecessor) for ${statusFromEvent} on ${maskReference(parsed.referenceId)}`,
    );
    return true;
  }

  Object.assign(transaction, setFields);

  // L-05: Mark seen in KV only AFTER MongoDB persistence succeeds so transient DB errors can retry.
  await markSeenInWebhookKv(deps, parsed);
  deps.logger.log(
    `Membership webhook processed: ${parsed.eventType} for ${maskReference(parsed.referenceId)}`,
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
      "/api/membership/webhook",
    );
    return true;
  }

  await dispatchWebhookOutcome(
    deps,
    transaction,
    prior.status,
    statusFromEvent,
    true,
  );
  return true;
}

export async function handleWebhookHelper(
  deps: WebhookHandlerDeps,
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
  if (!parsed.referenceId) {
    deps.logger.warn("Membership webhook without reference");
    return;
  }

  const handled = await processVerifiedMembershipWebhookHelper(
    deps,
    event,
    parsed,
  );
  if (!handled) {
    deps.logger.warn(
      `Membership webhook for unknown reference: ${maskReference(parsed.referenceId)}`,
    );
  }
}
