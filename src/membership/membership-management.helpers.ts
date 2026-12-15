import { BadRequestException, NotFoundException, Logger } from "@nestjs/common";
import { Model } from "mongoose";
import { MembershipTransactionDocument } from "./schemas/membership-transaction.schema";
import { UsersService } from "../users/users.service";
import { AlegraService } from "../alegra/alegra.service";
import { sanitizeAlegraErrorForUser } from "../alegra/alegra.constants";
import { maskReference } from "../common/utils/log-redact.util";
import {
  formatStoredMembershipDescription,
  buildBoldConfig,
} from "./membership-formatting.helpers";
import { syncWithBold, MembershipSyncDeps } from "./membership-sync.helpers";
import { BOLD_SYNCABLE_STATUSES } from "../payments/bold.helpers";

export async function getMembershipPaymentHelper(
  deps: MembershipSyncDeps,
  userId: string,
  reference: string,
) {
  const transaction = await deps.transactionModel.findOne({
    userId,
    reference,
  });
  if (!transaction) {
    throw new NotFoundException("Transacción de membresía no encontrada");
  }

  if (
    BOLD_SYNCABLE_STATUSES.includes(transaction.status) &&
    transaction.amount > 0
  ) {
    await syncWithBold(deps, transaction);
  }

  const description = formatStoredMembershipDescription(
    transaction.paymentPlan,
    transaction.isRenewal,
    transaction.installmentNumber,
    transaction.installmentTotal,
  );

  const result: Record<string, unknown> = {
    reference: transaction.reference,
    type: "membership",
    purpose: "membership",
    paymentPlan: transaction.paymentPlan,
    amount: transaction.amount,
    installmentNumber: transaction.installmentNumber,
    installmentTotal: transaction.installmentTotal,
    isRenewal: transaction.isRenewal,
    status: transaction.status,
    paidAt: transaction.paidAt,
    paymentMethod: transaction.paymentMethod ?? null,
    description,
    requiresPayment: transaction.status === "PENDING",
  };

  if (transaction.status === "PENDING" && transaction.amount > 0) {
    result.boldConfig = buildBoldConfig(
      deps.configService,
      transaction.reference,
      transaction.amount,
      description,
    );
  }

  return result;
}

export async function getMembershipStatusHelper(
  deps: {
    transactionModel: Model<MembershipTransactionDocument>;
    usersService: UsersService;
    alegraService: AlegraService;
  },
  userId: string,
) {
  const user = await deps.usersService.findById(userId);
  if (!user) throw new NotFoundException("Usuario no encontrado");

  const now = new Date();
  const isExpired =
    user.membershipExpiryDate != null &&
    new Date(user.membershipExpiryDate) < now;

  const isInGracePeriod =
    isExpired &&
    user.membershipGracePeriodEnd != null &&
    new Date(user.membershipGracePeriodEnd) > now;

  const transactions = await deps.transactionModel
    .find({ userId })
    .sort({ createdAt: -1 })
    .limit(200)
    .select("-webhookEvents -__v");

  const alegraInvoices = await deps.alegraService.getInvoicesForUser(userId);

  return {
    role: user.role,
    membershipLevel: user.membershipLevel,
    membershipStartDate: user.membershipStartDate,
    membershipExpiryDate: user.membershipExpiryDate,
    membershipGracePeriodEnd: user.membershipGracePeriodEnd,
    isExpired,
    isInGracePeriod,
    membershipExpired: user.membershipExpired,
    membershipPaymentPlan: user.membershipPaymentPlan,
    installmentsPaid: user.installmentsPaid,
    installmentsTotal: user.installmentsTotal,
    renewalInstallmentsPaid: user.renewalInstallmentsPaid,
    partialPaymentCredit: user.partialPaymentCredit,
    transactions: transactions.map((t) => {
      const key = `${t.reference}:membership`;
      const inv = alegraInvoices.get(key);
      return {
        reference: t.reference,
        amount: t.amount,
        status: t.status,
        installmentNumber: t.installmentNumber,
        installmentTotal: t.installmentTotal,
        paymentPlan: t.paymentPlan,
        isRenewal: t.isRenewal,
        paidAt: t.paidAt,
        createdAt: t.createdAt,
        invoice: inv
          ? {
              alegraInvoiceId: inv.alegraInvoiceId,
              invoiceNumber: inv.alegraInvoiceNumber,
              cufe: inv.cufe,
              stampStatus: inv.stampStatus,
              status: inv.status,
              emailed: inv.emailed,
              errorMessage: sanitizeAlegraErrorForUser(inv.errorMessage),
            }
          : null,
      };
    }),
  };
}

export async function cancelPendingMembershipTransactionHelper(
  deps: {
    transactionModel: Model<MembershipTransactionDocument>;
    usersService: UsersService;
    logger: Logger;
  },
  userId: string,
  reference: string,
): Promise<{ message: string }> {
  // F-03: Transición atómica de PENDING a VOIDED
  const transaction = await deps.transactionModel.findOneAndUpdate(
    {
      userId,
      reference,
      status: "PENDING",
    },
    { $set: { status: "VOIDED" } },
    { returnDocument: "after" },
  );

  if (!transaction) {
    const existing = await deps.transactionModel.findOne({ userId, reference });
    if (!existing) {
      throw new NotFoundException("Transacción de membresía no encontrada");
    }
    throw new BadRequestException(
      "Solo se pueden cancelar transacciones pendientes",
    );
  }

  if (transaction.creditUsedAmount > 0 && !transaction.creditReverted) {
    const claimed = await deps.transactionModel.findOneAndUpdate(
      {
        _id: transaction._id,
        creditReverted: false,
        creditUsedAmount: { $gt: 0 },
      },
      { $set: { creditReverted: true } },
      { returnDocument: "after" },
    );
    if (claimed) {
      const reverted = await deps.usersService.revertPartialPaymentCredit(
        claimed.userId,
        claimed.creditUsedAmount,
      );
      if (!reverted) {
        await deps.transactionModel.updateOne(
          { _id: claimed._id },
          { $set: { creditReverted: false } },
        );
      }
    }
  }

  deps.logger.log(
    `Membership transaction cancelled by user: ref=${maskReference(reference)}`,
  );

  return { message: "Transacción de membresía cancelada exitosamente" };
}
