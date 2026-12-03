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

export interface FullyPaidWithCreditParams {
  userId: string;
  dto: CreateMembershipPaymentDto;
  totalAmount: number;
  ctx: MembershipPaymentContext;
  creditUsedAmount: number;
  now: Date;
  seasonYear?: number;
}

export async function handleFullyPaidWithCreditHelper(
  deps: MembershipCreationDeps,
  params: FullyPaidWithCreditParams,
) {
  const { userId, dto, totalAmount, ctx, creditUsedAmount, now, seasonYear } =
    params;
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

function validateMembershipEligibility(
  user: {
    role: string;
    membershipExpiryDate?: Date | string | null;
    membershipGracePeriodEnd?: Date | string | null;
  },
  isRenewal: boolean,
  now: Date,
): void {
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
}

function resolveMembershipPlanAmounts(
  membershipPricing:
    | {
        renewalAmount?: number;
        newMemberAmount?: number;
        installmentAmount?: number;
        installmentsTotal?: number;
      }
    | undefined,
  paymentPlan: CreateMembershipPaymentDto["paymentPlan"],
  isRenewal: boolean,
): { totalAmount: number; installmentTotal: number } {
  const singleAmount = isRenewal
    ? (membershipPricing?.renewalAmount ?? MEMBERSHIP_RENEWAL_AMOUNT)
    : (membershipPricing?.newMemberAmount ?? MEMBERSHIP_NEW_MEMBER_AMOUNT);
  const installmentAmt =
    membershipPricing?.installmentAmount ?? INSTALLMENT_AMOUNT;
  const installmentsTot =
    membershipPricing?.installmentsTotal ?? INSTALLMENTS_TOTAL;
  return {
    totalAmount: paymentPlan === "single" ? singleAmount : installmentAmt,
    installmentTotal: paymentPlan === "single" ? 1 : installmentsTot,
  };
}

function assertMinimumBoldAmountIfNoCredit(
  dto: CreateMembershipPaymentDto,
  totalAmount: number,
): void {
  const usesCredit =
    Boolean(dto.useCredit) &&
    typeof dto.creditAmount === "number" &&
    dto.creditAmount > 0;
  if (!usesCredit && totalAmount !== 0 && totalAmount < BOLD_MIN_AMOUNT_COP) {
    throw new BadRequestException(
      `El monto mínimo para pagos con Bold es $${BOLD_MIN_AMOUNT_COP.toLocaleString("es-CO")} COP`,
    );
  }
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
  validateMembershipEligibility(user, isRenewal, now);

  const pricingConfig = await deps.pricingConfigService.getConfig();
  if (dto.paymentPlan === "single") {
    validateCampaignEnrollmentEligibility(
      pricingConfig.campaign,
      pricingConfig.seasonYear,
      now,
      isRenewal,
    );
  }

  const { totalAmount, installmentTotal } = resolveMembershipPlanAmounts(
    pricingConfig.membership,
    dto.paymentPlan,
    isRenewal,
  );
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
  assertMinimumBoldAmountIfNoCredit(dto, totalAmount);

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
    return handleFullyPaidWithCreditHelper(deps, {
      userId,
      dto,
      totalAmount,
      ctx: { installmentNumber, installmentTotal, isRenewal },
      creditUsedAmount,
      now,
      seasonYear,
    });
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
