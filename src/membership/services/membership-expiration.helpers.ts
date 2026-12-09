import { Logger } from "@nestjs/common";
import { Model } from "mongoose";
import { UserDocument, UserRole } from "../../users/schemas/user.schema";
import { INSTALLMENT_AMOUNT } from "../membership.constants";
import type { NotificationsService } from "../../notifications/notifications.service";
import {
  NotificationType,
  NotificationPriority,
} from "../../notifications/schemas/notification.schema";
import {
  AuditSeverity,
  type SecurityAuditService,
} from "../../common/audit/security-audit.service";
import { maskUserId } from "../../common/utils/log-redact.util";

export async function executeRevokeWithoutCredit(
  userModel: Model<UserDocument>,
  notificationsService: NotificationsService,
  member: UserDocument,
  now: Date,
  logger: Logger,
  onUserDemoted?: (betterAuthId?: string | null) => Promise<void>,
): Promise<void> {
  const updateResult = await userModel.findOneAndUpdate(
    {
      _id: member._id,
      role: UserRole.MEMBER,
      membershipExpired: false,
      membershipGracePeriodEnd: { $lt: now },
    },
    {
      role: UserRole.USER,
      membershipLevel: null,
      membershipStartDate: null,
      membershipExpiryDate: null,
      membershipPaymentPlan: null,
      installmentsPaid: 0,
      membershipGracePeriodEnd: null,
      membershipExpired: true,
      renewalInstallmentsPaid: 0,
    },
    { returnDocument: "after" },
  );
  if (!updateResult) {
    logger.log(
      `Skipping expiration for ${maskUserId(String(member._id))} — membership was renewed or role changed between find and update.`,
    );
    return;
  }

  if (onUserDemoted) {
    await onUserDemoted(updateResult.betterAuthId);
  }

  logger.log(
    `User ${maskUserId(String(member._id))} reverted to user role after grace period expiration`,
  );

  await notificationsService.create({
    userId: String(member._id),
    type: NotificationType.MEMBERSHIP_REVOKED,
    title: "Membresía revocada",
    message:
      "Tu periodo de gracia finalizó y tu membresía Legend fue revocada. Puedes adquirir una nueva membresía cuando lo desees.",
    priority: NotificationPriority.HIGH,
    notifyCategory: "Membresia y pagos",
  });
}

export async function executeRevokeWithPartialCredit(
  userModel: Model<UserDocument>,
  notificationsService: NotificationsService,
  member: UserDocument,
  now: Date,
  partialRenewalCount: number,
  logger: Logger,
  options?: {
    computedCreditAmount?: number;
    onUserDemoted?: (betterAuthId?: string | null) => Promise<void>;
    auditService?: SecurityAuditService;
  },
): Promise<void> {
  const creditAmount =
    typeof options?.computedCreditAmount === "number" &&
    options.computedCreditAmount > 0
      ? options.computedCreditAmount
      : partialRenewalCount * INSTALLMENT_AMOUNT;

  if (member.partialPaymentCredit) {
    logger.warn(
      `Skipping credit grant for ${maskUserId(String(member._id))}: a credit already exists (${(member.partialPaymentCredit as { amount: number }).amount} COP, type ${(member.partialPaymentCredit as { type?: string }).type}). Manual reconciliation required for ${partialRenewalCount} renewal installments (${creditAmount} COP).`,
    );
    await options?.auditService?.recordEvent({
      requestId: `cron-exp-${Date.now()}`,
      eventType: "MEMBERSHIP_EXPIRATION_CREDIT_COLLISION",
      severity: AuditSeverity.CRITICAL,
      clientIp: "internal-cron",
      method: "CRON",
      path: "/api/internal/cron/membership-expiration",
      statusCode: 200,
      userId: String(member._id),
      details: {
        partialRenewalCount,
        pendingRenewalCreditAmount: creditAmount,
        existingCreditAmount: (
          member.partialPaymentCredit as { amount?: number }
        ).amount,
        existingCreditType: (member.partialPaymentCredit as { type?: string })
          .type,
      },
    });
    await executeRevokeWithoutCredit(
      userModel,
      notificationsService,
      member,
      now,
      logger,
      options?.onUserDemoted,
    );
    return;
  }

  const updateResult = await userModel.findOneAndUpdate(
    {
      _id: member._id,
      role: UserRole.MEMBER,
      membershipExpired: false,
      membershipGracePeriodEnd: { $lt: now },
      partialPaymentCredit: null,
    },
    {
      role: UserRole.USER,
      membershipLevel: null,
      membershipStartDate: null,
      membershipExpiryDate: null,
      membershipPaymentPlan: null,
      installmentsPaid: 0,
      membershipGracePeriodEnd: null,
      membershipExpired: true,
      renewalInstallmentsPaid: 0,
      partialPaymentCredit: {
        amount: creditAmount,
        installmentsPaid: partialRenewalCount,
        originalCurrency: "COP",
        createdAt: now,
        type: "pending",
        usedAmount: 0,
        expiresAt: null,
        refundRequestedAt: null,
        convertedAt: null,
        notes: `Crédito generado por ${partialRenewalCount} cuotas de renovación no completadas. El usuario debe elegir: crédito para membresía, crédito para servicios, o reembolso.`,
      },
    },
    { returnDocument: "after" },
  );
  if (!updateResult) {
    logger.log(
      `Skipping expiration for ${maskUserId(String(member._id))} — membership was renewed, role changed, or a credit was set concurrently.`,
    );
    return;
  }

  if (options?.onUserDemoted) {
    await options.onUserDemoted(updateResult.betterAuthId);
  }

  logger.log(
    `User ${maskUserId(String(member._id))} reverted to user role. ${partialRenewalCount} renewal installments converted to pending credit (${creditAmount} COP).`,
  );

  await notificationsService.create({
    userId: String(member._id),
    type: NotificationType.MEMBERSHIP_REVOKED,
    title: "Membresía revocada",
    message: `Tu membresía Legend fue revocada. Convertimos tus ${partialRenewalCount} cuotas de renovación en un crédito de ${creditAmount.toLocaleString("es-CO")} COP. Elige qué hacer con él desde tu panel de membresía.`,
    priority: NotificationPriority.HIGH,
    metadata: {
      creditAmount,
      partialRenewalCount,
    },
    notifyCategory: "Membresia y pagos",
  });
}
