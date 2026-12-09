import { Injectable, Logger, Optional } from "@nestjs/common";
import { BirdContactService } from "../../bird/bird-contact.service";
import { Cron, CronExpression } from "@nestjs/schedule";
import { InjectModel } from "@nestjs/mongoose";
import { Model } from "mongoose";
import { User, UserDocument, UserRole } from "../../users/schemas/user.schema";
import {
  MembershipTransaction,
  MembershipTransactionDocument,
} from "../schemas/membership-transaction.schema";
import { NotificationsService } from "../../notifications/notifications.service";
import {
  NotificationType,
  NotificationPriority,
} from "../../notifications/schemas/notification.schema";
import { KvCacheService } from "../../kv/kv-cache.service";
import { SecurityAuditService } from "../../common/audit/security-audit.service";
import {
  executeRevokeWithoutCredit,
  executeRevokeWithPartialCredit,
} from "./membership-expiration.helpers";

@Injectable()
export class MembershipExpirationService {
  private readonly logger = new Logger(MembershipExpirationService.name);
  private static readonly BATCH_SIZE = 20;
  private static readonly MAX_CRON_BATCH = 500;

  constructor(
    @InjectModel(User.name)
    private readonly userModel: Model<UserDocument>,
    private readonly notificationsService: NotificationsService,
    @Optional()
    private readonly birdContactService?: BirdContactService,
    @Optional()
    private readonly kvCache?: KvCacheService,
    @Optional()
    private readonly auditService?: SecurityAuditService,
    @Optional()
    @InjectModel(MembershipTransaction.name)
    private readonly membershipTxModel?: Model<MembershipTransactionDocument>,
  ) {}

  private async invalidateUserAuthCache(
    betterAuthId?: string | null,
  ): Promise<void> {
    if (!betterAuthId || !this.kvCache) return;
    await this.kvCache.delete(`user:ba:${betterAuthId}`, true).catch(() => {});
  }

  private processInBatches<T>(
    items: T[],
    processor: (item: T) => Promise<void>,
  ): Promise<void> {
    const batches: T[][] = [];
    for (
      let i = 0;
      i < items.length;
      i += MembershipExpirationService.BATCH_SIZE
    ) {
      batches.push(items.slice(i, i + MembershipExpirationService.BATCH_SIZE));
    }
    return batches.reduce<Promise<void>>(
      (chain, batch) =>
        chain.then(async () => {
          await Promise.all(batch.map((item) => processor(item)));
        }),
      Promise.resolve(),
    );
  }

  @Cron(CronExpression.EVERY_DAY_AT_MIDNIGHT)
  async handleMembershipExpiration() {
    this.logger.log("Running membership expiration check...");

    const now = new Date();
    await this.startGracePeriods(now);
    await this.revokeExpiredGracePeriodMembers(now);

    this.logger.log("Membership expiration check completed");
  }

  /**
   * Inicia el periodo de gracia para los miembros cuya membresia expiro y
   * aun no tienen periodo de gracia asignado.
   */
  private async startGracePeriods(now: Date): Promise<void> {
    const expiredMembers = await this.userModel
      .find({
        role: UserRole.MEMBER,
        membershipExpiryDate: { $lt: now },
        membershipGracePeriodEnd: null,
        membershipExpired: false,
      })
      .limit(MembershipExpirationService.MAX_CRON_BATCH);
    if (expiredMembers.length === 0) return;

    this.logger.log(
      `Found ${expiredMembers.length} members with expired membership. Starting grace period...`,
    );

    const gracePeriodEnd = new Date(now);
    gracePeriodEnd.setMonth(gracePeriodEnd.getMonth() + 1);

    await this.processInBatches(expiredMembers, (member) =>
      this.startGracePeriodFor(member, now, gracePeriodEnd),
    );
  }

  /** Inicia el periodo de gracia de un miembro concreto (con guarda atomica M-8). */
  private async startGracePeriodFor(
    member: UserDocument,
    now: Date,
    gracePeriodEnd: Date,
  ): Promise<void> {
    // M-8: Atomic precondition check — only start grace period if
    //       not renewed/refreshed between find() and updateOne()
    const updateResult = await this.userModel.findOneAndUpdate(
      {
        _id: member._id,
        membershipExpired: false,
        membershipGracePeriodEnd: null,
        membershipExpiryDate: { $lt: now },
      },
      { membershipGracePeriodEnd: gracePeriodEnd },
      { returnDocument: "after" },
    );
    if (!updateResult) {
      this.logger.log(
        `Skipping grace period for ${String(member._id)} — membership state changed between find and update.`,
      );
      return;
    }

    this.logger.log(
      `Grace period started for user ${String(member._id)}. Ends: ${gracePeriodEnd.toISOString()}`,
    );

    await this.notificationsService.create({
      userId: String(member._id),
      type: NotificationType.MEMBERSHIP_GRACE_PERIOD,
      title: "Membresía expirada — Periodo de gracia",
      message: `Tu membresía Legend expiró. Tienes hasta el ${gracePeriodEnd.toLocaleDateString("es-CO")} para renovar y mantener tus beneficios.`,
      priority: NotificationPriority.HIGH,
      metadata: {
        previousExpiry: member.membershipExpiryDate,
        gracePeriodEnd: gracePeriodEnd.toISOString(),
      },
      notifyCategory: "Membresia y pagos",
    });

    this.birdContactService?.syncUser(member).catch(() => {});
  }

  /**
   * Revoca la membresia de los miembros cuyo periodo de gracia ya expiro,
   * convirtiendo cuotas parciales en credito cuando corresponda.
   */
  private async revokeExpiredGracePeriodMembers(now: Date): Promise<void> {
    const gracePeriodExpired = await this.userModel
      .find({
        role: UserRole.MEMBER,
        membershipGracePeriodEnd: { $lt: now },
        membershipExpired: false,
      })
      .limit(MembershipExpirationService.MAX_CRON_BATCH);
    if (gracePeriodExpired.length === 0) return;

    this.logger.log(
      `Found ${gracePeriodExpired.length} members with expired grace period. Reverting to user role...`,
    );

    await this.processInBatches(gracePeriodExpired, (member) =>
      this.revokeExpiredMember(member, now),
    );
  }

  /** Revoca un miembro con periodo de gracia expirado, con o sin cuotas parciales. */
  private async revokeExpiredMember(
    member: UserDocument,
    now: Date,
  ): Promise<void> {
    const partialRenewalCount = member.renewalInstallmentsPaid ?? 0;
    if (partialRenewalCount > 0) {
      await this.revokeWithPartialCredit(member, now, partialRenewalCount);
    } else {
      await this.revokeWithoutCredit(member, now);
    }
    this.birdContactService?.syncUser(member).catch(() => {});
  }

  private async computeApprovedRenewalCreditAmount(
    member: UserDocument,
    partialRenewalCount: number,
  ): Promise<number | undefined> {
    if (!this.membershipTxModel || partialRenewalCount <= 0) return undefined;
    try {
      const startWindow = member.membershipStartDate ?? new Date(0);
      const txs = await this.membershipTxModel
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

  private async revokeWithPartialCredit(
    member: UserDocument,
    now: Date,
    partialRenewalCount: number,
  ): Promise<void> {
    const computedCreditAmount = await this.computeApprovedRenewalCreditAmount(
      member,
      partialRenewalCount,
    );
    return executeRevokeWithPartialCredit(
      this.userModel,
      this.notificationsService,
      member,
      now,
      partialRenewalCount,
      this.logger,
      {
        computedCreditAmount,
        onUserDemoted: (baId) => this.invalidateUserAuthCache(baId),
        auditService: this.auditService,
      },
    );
  }

  private async revokeWithoutCredit(
    member: UserDocument,
    now: Date,
  ): Promise<void> {
    return executeRevokeWithoutCredit(
      this.userModel,
      this.notificationsService,
      member,
      now,
      this.logger,
      (baId) => this.invalidateUserAuthCache(baId),
    );
  }

  /**
   * Idempotent edge-workflow activation verification (called by cloudflare-edge MembershipLifecycleWorkflow).
   * Never activates unpaid memberships — verifies current membership state in DB.
   */
  async confirmWorkflowActivationState(
    userId: string,
    membershipId: string,
  ): Promise<{
    active: boolean;
    membershipId: string;
    membershipLevel: string | null;
    membershipExpiryDate: string | null;
  }> {
    const user = await this.userModel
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

  /**
   * Idempotent single-member expiration sweep invoked by cloudflare-edge MembershipLifecycleWorkflow.
   */
  async sweepSingleMemberExpiration(
    userId: string,
    membershipId: string,
  ): Promise<{
    membershipId: string;
    expired: boolean;
    gracePeriodStarted: boolean;
    revoked: boolean;
  }> {
    const now = new Date();
    const member = await this.userModel.findById(userId);
    if (member?.role !== (UserRole.MEMBER as string)) {
      return {
        membershipId,
        expired: true,
        gracePeriodStarted: false,
        revoked: false,
      };
    }

    if (
      !member.membershipExpired &&
      member.membershipGracePeriodEnd &&
      member.membershipGracePeriodEnd.getTime() < now.getTime()
    ) {
      await this.revokeExpiredMember(member, now);
      return {
        membershipId,
        expired: true,
        gracePeriodStarted: false,
        revoked: true,
      };
    }

    if (
      !member.membershipExpired &&
      !member.membershipGracePeriodEnd &&
      member.membershipExpiryDate &&
      member.membershipExpiryDate.getTime() < now.getTime()
    ) {
      const gracePeriodEnd = new Date(now);
      gracePeriodEnd.setMonth(gracePeriodEnd.getMonth() + 1);
      await this.startGracePeriodFor(member, now, gracePeriodEnd);
      return {
        membershipId,
        expired: true,
        gracePeriodStarted: true,
        revoked: false,
      };
    }

    return {
      membershipId,
      expired: Boolean(member.membershipExpired),
      gracePeriodStarted: false,
      revoked: false,
    };
  }
}
