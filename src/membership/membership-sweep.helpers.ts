import { Logger } from "@nestjs/common";
import { Model } from "mongoose";
import { MembershipTransactionDocument } from "./schemas/membership-transaction.schema";
import { UsersService } from "../users/users.service";
import {
  maskAmount,
  maskReference,
  maskUserId,
} from "../common/utils/log-redact.util";

export async function sweepAbandonedPaymentsHelper(
  deps: {
    transactionModel: Model<MembershipTransactionDocument>;
    usersService: UsersService;
    logger: Logger;
  },
  now: Date = new Date(),
): Promise<{ swept: number; creditReverted: number }> {
  const PENDING_TTL_MS = 48 * 60 * 60 * 1000;
  const cutoff = new Date(now.getTime() - PENDING_TTL_MS);

  const abandoned = await deps.transactionModel
    .find({
      status: "PENDING",
      createdAt: { $lt: cutoff },
      benefitGranted: false,
    })
    .limit(500);

  const results = await Promise.all(
    abandoned.map(async (tx) => {
      const updated = await deps.transactionModel.findOneAndUpdate(
        { _id: tx._id, status: "PENDING" },
        { $set: { status: "VOIDED" } },
        { returnDocument: "after" },
      );
      if (!updated) return { swept: false, creditReverted: 0 };

      let revertedAmount = 0;
      if (tx.creditUsedAmount > 0 && !updated.creditReverted) {
        const claimed = await deps.transactionModel.findOneAndUpdate(
          {
            _id: updated._id,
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
          if (reverted) {
            revertedAmount = claimed.creditUsedAmount;
            deps.logger.log(
              `Credit reverted by sweeper: user=${maskUserId(claimed.userId)} amount=${maskAmount(claimed.creditUsedAmount)} ref=${maskReference(claimed.reference)}`,
            );
          } else {
            await deps.transactionModel.updateOne(
              { _id: claimed._id },
              { $set: { creditReverted: false } },
            );
          }
        }
      }
      return { swept: true, creditReverted: revertedAmount };
    }),
  );

  const swept = results.filter((r) => r.swept).length;
  const creditReverted = results.reduce((acc, r) => acc + r.creditReverted, 0);

  deps.logger.log(
    `Pending sweeper: ${swept} VOIDED, ${maskAmount(creditReverted)} COP reverted`,
  );
  return { swept, creditReverted };
}
