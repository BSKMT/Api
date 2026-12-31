import { NotFoundException } from "@nestjs/common";
import { buildBoldConfigFor } from "./payments-creation.helpers";
import { syncWithBoldHelper } from "./payments-sync.helpers";
import {
  BOLD_CACHEABLE_TERMINAL_STATUSES,
  BOLD_SYNCABLE_STATUSES,
} from "./bold.helpers";
import type { PaymentStatusDeps } from "./payments-status.helpers";

interface CachedTransactionReceipt {
  reference: string;
  status: string;
  amount: number;
  description: string;
  tier: string;
  purpose: string;
  boldPaymentId: string | null;
  paymentMethod: string | null;
  createdAt: string | Date;
  updatedAt: string | Date;
  requiresPayment: false;
}

function isCompleteCachedReceipt(
  cached: unknown,
): cached is CachedTransactionReceipt {
  if (!cached || typeof cached !== "object") return false;
  const obj = cached as Record<string, unknown>;
  return (
    typeof obj["status"] === "string" &&
    BOLD_CACHEABLE_TERMINAL_STATUSES.has(obj["status"]) &&
    typeof obj["amount"] === "number" &&
    typeof obj["purpose"] === "string" &&
    obj["purpose"].length > 0 &&
    typeof obj["description"] === "string"
  );
}

export async function getTransactionStatusHelper(
  deps: PaymentStatusDeps,
  userId: string,
  reference: string,
): Promise<Record<string, unknown>> {
  const statusCacheKey = `pay:status:${userId}:${reference}`;
  const cached = await deps.kvCache.get<CachedTransactionReceipt>(
    statusCacheKey,
    true,
  );
  if (isCompleteCachedReceipt(cached)) {
    return {
      reference: cached.reference,
      status: cached.status,
      amount: cached.amount,
      description: cached.description,
      tier: cached.tier,
      purpose: cached.purpose,
      boldPaymentId: cached.boldPaymentId,
      paymentMethod: cached.paymentMethod,
      createdAt: cached.createdAt,
      updatedAt: cached.updatedAt,
      requiresPayment: false,
    };
  }

  const transaction = await deps.transactionModel.findOne({
    userId,
    reference,
  });
  if (!transaction) {
    if (deps.getMembershipPayment) {
      return deps.getMembershipPayment(userId, reference);
    }
    throw new NotFoundException("Transacción no encontrada");
  }

  if (
    BOLD_SYNCABLE_STATUSES.includes(transaction.status) &&
    transaction.amount > 0
  ) {
    await syncWithBoldHelper(
      {
        configService: deps.configService,
        transactionModel: deps.transactionModel,
        logger: deps.logger,
        kvCache: deps.kvCache,
        auditService: deps.auditService,
        linkPaymentByPurpose: deps.linkPaymentByPurpose,
        processAlegraInvoicing: deps.processAlegraInvoicing,
      },
      transaction,
    );
  }

  const result: Record<string, unknown> = {
    reference: transaction.reference,
    status: transaction.status,
    amount: transaction.amount,
    description: transaction.description,
    tier: transaction.tier,
    purpose: transaction.purpose,
    boldPaymentId: transaction.boldPaymentId ?? null,
    paymentMethod: transaction.paymentMethod ?? null,
    createdAt: transaction.createdAt,
    updatedAt: transaction.updatedAt,
    requiresPayment: transaction.status === "PENDING",
  };

  if (transaction.status === "PENDING" && transaction.amount > 0) {
    result.boldConfig = buildBoldConfigFor(
      deps.configService,
      transaction.reference,
      transaction.amount,
      transaction.description,
    );
  }

  if (BOLD_CACHEABLE_TERMINAL_STATUSES.has(transaction.status)) {
    const receiptSnapshot: CachedTransactionReceipt = {
      reference: transaction.reference,
      status: transaction.status,
      amount: transaction.amount,
      description: transaction.description,
      tier: transaction.tier,
      purpose: transaction.purpose,
      boldPaymentId: transaction.boldPaymentId ?? null,
      paymentMethod: transaction.paymentMethod ?? null,
      createdAt: transaction.createdAt,
      updatedAt: transaction.updatedAt,
      requiresPayment: false,
    };
    await deps.kvCache
      .set(statusCacheKey, receiptSnapshot, 24 * 60 * 60, true)
      .catch(() => {});
  }

  return result;
}
