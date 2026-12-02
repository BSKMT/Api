import { BadRequestException, NotFoundException } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { CreateMembershipPaymentDto } from "./dto/create-membership-payment.dto";
import { BOLD_MIN_AMOUNT_COP } from "../payments/bold.helpers";
import {
  maskAmount,
  maskReference,
  maskUserId,
} from "../common/utils/log-redact.util";
import type { EnvironmentConfig } from "../config/config.interface";
import {
  INSTALLMENTS_TOTAL,
  MEMBERSHIP_NEW_MEMBER_AMOUNT,
  MEMBERSHIP_RENEWAL_AMOUNT,
  INSTALLMENT_AMOUNT,
} from "./membership.constants";
import {
  MembershipPaymentContext,
  applyCreditIfRequested,
} from "./membership-credit-apply.helpers";
import {
  formatMembershipDescription,
  buildMembershipReference,
  buildBoldConfig,
  validateRenewalEligibility,
  validateNewMembershipEligibility,
  validateCampaignEnrollmentEligibility,
  computeNextInstallmentNumber,
  assertNoPendingMembershipTransaction,
} from "./membership-formatting.helpers";

import type { MembershipCreationDeps } from "./membership.interfaces";

export type { MembershipCreationDeps };

export function buildPendingPaymentResponse(
  configService: ConfigService<EnvironmentConfig>,
  reference: string,
  totalAmount: number,
  remainingAmount: number,
  creditUsedAmount: number,
  ctx: MembershipPaymentContext,
  description: string,
) {
  const { installmentNumber, installmentTotal, isRenewal } = ctx;
  return {
    reference,
    amount: remainingAmount,
    totalAmount,
    creditUsed: creditUsedAmount,
    remainingAmount,
    status: "PENDING",
    installmentNumber,
    installmentTotal,
    isRenewal,
    paidWithCredit: creditUsedAmount > 0,
    description,
    boldConfig: buildBoldConfig(
      configService,
      reference,
      remainingAmount,
      description,
    ),
  };
}

export async function handleFullyPaidWithCreditHelper(
  deps: MembershipCreationDeps,
  userId: string,
  dto: CreateMembershipPaymentDto,
  totalAmount: number,
  ctx: MembershipPaymentContext,
  creditUsedAmount: number,
  now: Date,
  seasonYear?: number,
) {
  const { installmentNumber, installmentTotal, isRenewal } = ctx;
  const reference = buildMembershipReference(
    dto.paymentPlan,
    isRenewal,
    installmentNumber,
    userId,
  );
  const transaction = new deps.transactionModel({
    userId,
    reference,
    paymentPlan: dto.paymentPlan,
    amount: totalAmount,
    installmentNumber,
    installmentTotal,
    status: "APPROVED",
    isRenewal,
    creditUsedAmount,
    seasonYear: seasonYear ?? now.getUTCFullYear(),
    paidAt: now,
    paymentMethod: "credit",
  });
  try {
    await transaction.save();
  } catch (err) {
    if (creditUsedAmount > 0) {
      await deps.usersService
        .revertPartialPaymentCredit(userId, creditUsedAmount)
        .catch(() => {});
    }
    throw err;
  }
  await deps.processApprovedPayment(transaction);
  deps.logger.log(
    `Membership fully paid with credit: user=${maskUserId(userId)} ref=${maskReference(reference)}`,
  );
  return {
    reference,
    amount: totalAmount,
    creditUsed: creditUsedAmount,
    remainingAmount: 0,
    status: "APPROVED",
    installmentNumber,
    installmentTotal,
    isRenewal,
    paidWithCredit: true,
    description: formatMembershipDescription(
      isRenewal,
      dto.paymentPlan,
      installmentNumber,
      installmentTotal,
      true,
    ),
  };
}

export async function createMembershipPaymentHelper(
  deps: MembershipCreationDeps,
  userId: string,
  dto: CreateMembershipPaymentDto,
) {
  const user = await deps.usersService.findById(userId);
  if (!user) throw new NotFoundException("Usuario no encontrado");

  const isRenewal = dto.isRenewal === true;
  const now = new Date();
  const membershipExpired =
    user.membershipExpiryDate != null &&
    new Date(user.membershipExpiryDate) < now;
  const isInGracePeriod =
    membershipExpired &&
    user.membershipGracePeriodEnd != null &&
    new Date(user.membershipGracePeriodEnd) > now;

  if (isRenewal) {
    validateRenewalEligibility(user.role, isInGracePeriod, membershipExpired);
  } else {
    validateNewMembershipEligibility(user.role, membershipExpired);
  }

  const pricingConfig = await deps.pricingConfigService.getConfig();
  if (dto.paymentPlan === "single") {
    validateCampaignEnrollmentEligibility(
      pricingConfig.campaign,
      pricingConfig.seasonYear,
      now,
      isRenewal,
    );
  }
  const renewalAmt =
    pricingConfig.membership?.renewalAmount ?? MEMBERSHIP_RENEWAL_AMOUNT;
  const newMemberAmt =
    pricingConfig.membership?.newMemberAmount ?? MEMBERSHIP_NEW_MEMBER_AMOUNT;
  const singleAmount = isRenewal ? renewalAmt : newMemberAmt;

  const installmentAmt =
    pricingConfig.membership?.installmentAmount ?? INSTALLMENT_AMOUNT;
  const totalAmount =
    dto.paymentPlan === "single" ? singleAmount : installmentAmt;

  const installmentsTot =
    pricingConfig.membership?.installmentsTotal ?? INSTALLMENTS_TOTAL;
  const installmentTotal = dto.paymentPlan === "single" ? 1 : installmentsTot;
  const installmentNumber =
    dto.paymentPlan === "installment"
      ? await computeNextInstallmentNumber(
          deps.transactionModel,
          userId,
          isRenewal,
        )
      : 1;

  await assertNoPendingMembershipTransaction(
    deps.transactionModel,
    userId,
    dto.paymentPlan,
    isRenewal,
    installmentNumber,
  );

  const seasonYear = pricingConfig.seasonYear ?? now.getUTCFullYear();

  if (
    (!dto.useCredit || !dto.creditAmount || dto.creditAmount <= 0) &&
    totalAmount !== 0 &&
    totalAmount < BOLD_MIN_AMOUNT_COP
  ) {
    throw new BadRequestException(
      `El monto mínimo para pagos con Bold es $${BOLD_MIN_AMOUNT_COP.toLocaleString("es-CO")} COP`,
    );
  }

  const { creditUsedAmount, remainingAmount } = await applyCreditIfRequested(
    {
      usersService: deps.usersService,
      creditTransactionModel: deps.creditTransactionModel,
      logger: deps.logger,
    },
    userId,
    dto,
    user,
    totalAmount,
    { installmentNumber, installmentTotal, isRenewal },
    now,
  );

  if (remainingAmount === 0 && creditUsedAmount > 0) {
    return handleFullyPaidWithCreditHelper(
      deps,
      userId,
      dto,
      totalAmount,
      { installmentNumber, installmentTotal, isRenewal },
      creditUsedAmount,
      now,
      seasonYear,
    );
  }

  const reference = buildMembershipReference(
    dto.paymentPlan,
    isRenewal,
    installmentNumber,
    userId,
  );
  const transaction = new deps.transactionModel({
    userId,
    reference,
    paymentPlan: dto.paymentPlan,
    amount: remainingAmount,
    installmentNumber,
    installmentTotal,
    status: "PENDING",
    isRenewal,
    seasonYear,
    creditUsedAmount: creditUsedAmount,
  });
  try {
    await transaction.save();
  } catch (err) {
    // M-05: Revert atomically reserved credit if transaction creation fails.
    if (creditUsedAmount > 0) {
      await deps.usersService
        .revertPartialPaymentCredit(userId, creditUsedAmount)
        .catch(() => {});
    }
    throw err;
  }

  const description = formatMembershipDescription(
    isRenewal,
    dto.paymentPlan,
    installmentNumber,
    installmentTotal,
  );

  deps.logger.log(
    `Membership payment intent: ref=${maskReference(reference)} user=${maskUserId(userId)} amount=${maskAmount(remainingAmount)} (total=${maskAmount(totalAmount)}, credit=${maskAmount(creditUsedAmount)}) plan=${dto.paymentPlan} installment=${installmentNumber}/${installmentTotal} renewal=${isRenewal}`,
  );

  return buildPendingPaymentResponse(
    deps.configService,
    reference,
    totalAmount,
    remainingAmount,
    creditUsedAmount,
    { installmentNumber, installmentTotal, isRenewal },
    description,
  );
}
