import * as crypto from "node:crypto";
import { BadRequestException, ConflictException, Logger } from "@nestjs/common";
import { Model } from "mongoose";
import {
  ServiceCreditTransactionDocument,
  CreditTransactionType,
  CreditSource,
} from "./schemas/service-credit-transaction.schema";
import { MembershipTransactionDocument } from "./schemas/membership-transaction.schema";
import { CreateMembershipPaymentDto } from "./dto/create-membership-payment.dto";
import { UsersService } from "../users/users.service";
import { CreditType } from "../users/schemas/user.schema";
import type { PartialPaymentCredit } from "../users/schemas/user.schema";
import type { NotificationsService } from "../notifications/notifications.service";
import {
  NotificationPriority,
  NotificationType,
} from "../notifications/schemas/notification.schema";
import {
  AuditSeverity,
  type SecurityAuditService,
} from "../common/audit/security-audit.service";
import type { AlegraService } from "../alegra/alegra.service";
import {
  maskAmount,
  maskReference,
  maskUserId,
} from "../common/utils/log-redact.util";
import { BOLD_MIN_AMOUNT_COP } from "../payments/bold.helpers";
import { processAlegraInvoicingHelper } from "./membership-invoicing.helpers";

export interface MembershipPaymentContext {
  installmentNumber: number;
  installmentTotal: number;
  isRenewal: boolean;
}

export function isCreditExpired(
  credit: { expiresAt: Date | null },
  now: Date,
): boolean {
  return credit.expiresAt ? new Date(credit.expiresAt) < now : false;
}

export async function applyCreditIfRequested(
  deps: {
    usersService: UsersService;
    creditTransactionModel: Model<ServiceCreditTransactionDocument>;
    logger: Logger;
  },
  userId: string,
  dto: CreateMembershipPaymentDto,
  user: { partialPaymentCredit?: PartialPaymentCredit | null },
  totalAmount: number,
  ctx: MembershipPaymentContext,
  now: Date,
): Promise<{ creditUsedAmount: number; remainingAmount: number }> {
  const { installmentNumber, installmentTotal, isRenewal } = ctx;
  if (!dto.useCredit || !dto.creditAmount || dto.creditAmount <= 0) {
    return { creditUsedAmount: 0, remainingAmount: totalAmount };
  }
  const credit = user.partialPaymentCredit;
  if (credit?.type !== CreditType.MEMBERSHIP) {
    throw new BadRequestException("No tienes crédito de membresía disponible");
  }
  if (isCreditExpired(credit, now)) {
    throw new BadRequestException("Tu crédito ha expirado");
  }
  const availableCredit = credit.amount - credit.usedAmount;
  if (availableCredit <= 0) {
    throw new BadRequestException(
      "Tu crédito ya ha sido utilizado por completo",
    );
  }

  const creditUsedAmount = Math.min(
    dto.creditAmount,
    availableCredit,
    totalAmount,
  );
  const remainingAmount = totalAmount - creditUsedAmount;

  if (remainingAmount !== 0 && remainingAmount < BOLD_MIN_AMOUNT_COP) {
    throw new BadRequestException(
      `El saldo restante tras aplicar crédito debe ser $0 o al menos $${BOLD_MIN_AMOUNT_COP.toLocaleString("es-CO")} COP para pagar con Bold.`,
    );
  }

  // A-3: Use atomic $inc with optimistic locking on expectedUsedAmount and CreditType guard
  const updated =
    await deps.usersService.incrementPartialPaymentCreditUsedAmount(
      userId,
      creditUsedAmount,
      credit.usedAmount,
      CreditType.MEMBERSHIP,
    );
  if (!updated) {
    throw new ConflictException(
      "Conflicto al aplicar crédito: tu saldo fue modificado. Intenta de nuevo.",
    );
  }

  const timestamp = Date.now();
  const shortUserId = userId.slice(-8);
  const creditRef = `CRU-${shortUserId}-${timestamp}-${crypto.randomBytes(4).toString("hex")}`;
  try {
    await deps.creditTransactionModel.create({
      userId,
      reference: creditRef,
      transactionType: CreditTransactionType.CREDIT_USED,
      creditSource: CreditSource.MEMBERSHIP,
      amount: creditUsedAmount,
      description: `Crédito aplicado a ${isRenewal ? "renovación" : "nueva"} membresía — cuota ${installmentNumber}/${installmentTotal}`,
      metadata: {
        membershipPaymentPlan: dto.paymentPlan,
        installmentNumber,
        isRenewal,
      },
    });
  } catch (err) {
    await deps.usersService
      .revertPartialPaymentCredit(userId, creditUsedAmount)
      .catch(() => {});
    throw err;
  }

  deps.logger.log(
    `Credit applied to membership: user=${maskUserId(userId)} creditAmount=${maskAmount(creditUsedAmount)} remaining=${maskAmount(remainingAmount)}`,
  );

  return { creditUsedAmount, remainingAmount };
}

export async function revertCreditIfUsed(
  deps: {
    usersService: UsersService;
    transactionModel: Model<MembershipTransactionDocument>;
    logger: Logger;
  },
  transaction: MembershipTransactionDocument,
): Promise<void> {
  if (transaction.creditUsedAmount <= 0 || transaction.creditReverted) {
    return;
  }

  // H-04: Atomically claim reversion BEFORE crediting user balance to prevent double-reversion races
  const claimed = await deps.transactionModel.findOneAndUpdate(
    {
      _id: transaction._id,
      creditReverted: false,
      creditUsedAmount: { $gt: 0 },
    },
    { $set: { creditReverted: true } },
    { returnDocument: "after" },
  );
  if (!claimed) {
    return;
  }

  const reverted = await deps.usersService.revertPartialPaymentCredit(
    claimed.userId,
    claimed.creditUsedAmount,
  );
  if (reverted) {
    deps.logger.log(
      `Credit reverted: user=${maskUserId(claimed.userId)} amount=${maskAmount(claimed.creditUsedAmount)} ref=${maskReference(claimed.reference)}`,
    );
  } else {
    await deps.transactionModel.updateOne(
      { _id: claimed._id },
      { $set: { creditReverted: false } },
    );
  }
}

/**
 * When Bold approves a retry on the same order_id after a prior SALE_REJECTED
 * reverted the user's partial payment credit, atomically attempt to re-consume
 * that credit. Returns true if credit was re-applied (or none was used), false
 * if the user no longer has enough available credit (caller blocks automatic
 * activation, logs a CRITICAL audit event, and still invoices the cash paid).
 */
export async function reapplyRevertedCreditIfNeeded(
  deps: {
    usersService: UsersService;
    transactionModel: Model<MembershipTransactionDocument>;
    logger: Logger;
  },
  transaction: MembershipTransactionDocument,
): Promise<boolean> {
  if (transaction.creditUsedAmount <= 0 || !transaction.creditReverted) {
    return true;
  }

  const user = await deps.usersService.findById(transaction.userId);
  const credit = user?.partialPaymentCredit;
  const available = credit ? credit.amount - credit.usedAmount : 0;
  if (
    !credit ||
    credit.type !== CreditType.MEMBERSHIP ||
    available < transaction.creditUsedAmount
  ) {
    deps.logger.error(
      `CRITICAL FINANCIAL EVENT: Bold retry approved ref=${maskReference(transaction.reference)} after partial credit (${maskAmount(transaction.creditUsedAmount)}) was reverted and is no longer available`,
    );
    return false;
  }

  const updated =
    await deps.usersService.incrementPartialPaymentCreditUsedAmount(
      transaction.userId,
      transaction.creditUsedAmount,
      credit.usedAmount,
      CreditType.MEMBERSHIP,
    );
  if (!updated) {
    deps.logger.error(
      `CRITICAL FINANCIAL EVENT: Optimistic lock failed re-applying reverted credit for retry-approved ref=${maskReference(transaction.reference)}`,
    );
    return false;
  }

  await deps.transactionModel.updateOne(
    { _id: transaction._id },
    { $set: { creditReverted: false } },
  );
  transaction.creditReverted = false;
  deps.logger.log(
    `Re-applied reverted credit on Bold retry approval: user=${maskUserId(transaction.userId)} amount=${maskAmount(transaction.creditUsedAmount)} ref=${maskReference(transaction.reference)}`,
  );
  return true;
}

/**
 * Security guard (OWASP A04 / NIST PR.DS-05):
 * Prevents partial-credit double-spend if a user fails attempt #1 (reverting credit),
 * spends that credit elsewhere, and then retries Bold paying only the reduced cash amount.
 * Records a CRITICAL audit alert, blocks automatic membership activation (`benefitGranted: true`),
 * notifies the user for manual balance reconciliation, and still invoices the real cash collected.
 */
export async function handleUnavailableCreditOnApprovedRetry(
  deps: {
    auditService?: SecurityAuditService;
    notificationsService?: NotificationsService;
    alegraService?: AlegraService;
    logger: Logger;
  },
  transaction: MembershipTransactionDocument,
  sourcePath: string,
): Promise<void> {
  deps.logger.error(
    `CRITICAL SECURITY EVENT: Blocking auto-activation for ref=${maskReference(transaction.reference)} because reverted partial credit (${maskAmount(transaction.creditUsedAmount)}) could not be re-applied`,
  );

  deps.auditService
    ?.recordEvent({
      requestId: crypto.randomUUID(),
      eventType: "MEMBERSHIP_BOLD_RETRY_CREDIT_EXHAUSTED",
      severity: AuditSeverity.CRITICAL,
      clientIp: "membership-payment",
      method: "POST",
      path: sourcePath,
      statusCode: 409,
      userId: transaction.userId,
      details: {
        reference: maskReference(transaction.reference),
        cashAmount: transaction.amount,
        creditUsedAmount: transaction.creditUsedAmount,
      },
    })
    .catch(() => {});

  if (deps.notificationsService) {
    await deps.notificationsService
      .create({
        userId: transaction.userId,
        type: NotificationType.MEMBERSHIP_PAYMENT_REJECTED,
        title: "Pago recibido — requiere validación de saldo",
        message: `Recibimos tu pago en Bold (${transaction.reference}), pero el crédito parcial previamente aplicado ya no está disponible. Nuestro equipo validará el saldo para activar tu membresía.`,
        priority: NotificationPriority.HIGH,
        metadata: {
          reference: transaction.reference,
          requiresManualReconciliation: true,
        },
        relatedReference: transaction.reference,
        notifyCategory: "Membresia y pagos",
      })
      .catch(() => {});
  }

  if (deps.alegraService && transaction.amount > 0) {
    await processAlegraInvoicingHelper(
      { alegraService: deps.alegraService, logger: deps.logger },
      transaction,
    );
  }
}
