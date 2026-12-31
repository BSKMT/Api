import { Model } from "mongoose";
import { UserDocument } from "../../users/schemas/user.schema";
import { MembershipTransactionDocument } from "../schemas/membership-transaction.schema";

export function processItemsInBatches<T>(
  items: T[],
  batchSize: number,
  processor: (item: T) => Promise<void>,
): Promise<void> {
  const batches: T[][] = [];
  for (let i = 0; i < items.length; i += batchSize) {
    batches.push(items.slice(i, i + batchSize));
  }
  return batches.reduce<Promise<void>>(
    (chain, batch) =>
      chain.then(async () => {
        await Promise.all(batch.map((item) => processor(item)));
      }),
    Promise.resolve(),
  );
}

export async function computeApprovedRenewalCreditAmount(
  membershipTxModel: Model<MembershipTransactionDocument> | undefined,
  member: UserDocument,
  partialRenewalCount: number,
): Promise<number | undefined> {
  if (!membershipTxModel || partialRenewalCount <= 0) return undefined;
  try {
    const startWindow = member.membershipStartDate ?? new Date(0);
    const txs = await membershipTxModel
      .find({
        userId: String(member._id),
        isRenewal: true,
        status: "APPROVED",
        createdAt: { $gte: startWindow },
      })
      .sort({ createdAt: -1 })
      .limit(partialRenewalCount)
      .select("amount")
      .lean();
    if (txs.length === 0) return undefined;
    const sum = txs.reduce(
      (acc, tx) => acc + (typeof tx.amount === "number" ? tx.amount : 0),
      0,
    );
    return sum > 0 ? sum : undefined;
  } catch {
    return undefined;
  }
}

export async function queryWorkflowActivationState(
  userModel: Model<UserDocument>,
  userId: string,
  membershipId: string,
): Promise<{
  active: boolean;
  membershipId: string;
  membershipLevel: string | null;
  membershipExpiryDate: string | null;
}> {
  const user = await userModel
    .findById(userId)
    .select("role membershipLevel membershipExpired membershipExpiryDate")
    .lean();
  if (!user) {
    return {
      active: false,
      membershipId,
      membershipLevel: null,
      membershipExpiryDate: null,
    };
  }
  const expiry = user.membershipExpiryDate
    ? new Date(user.membershipExpiryDate)
    : null;
  const isActive =
    Boolean(user.membershipLevel) &&
    user.membershipExpired !== true &&
    Boolean(expiry && expiry.getTime() > Date.now());
  return {
    active: isActive,
    membershipId,
    membershipLevel: user.membershipLevel ?? null,
    membershipExpiryDate: expiry ? expiry.toISOString() : null,
  };
}
