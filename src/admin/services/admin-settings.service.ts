import {
  Injectable,
  Logger,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
  Optional,
} from "@nestjs/common";
import { InjectModel } from "@nestjs/mongoose";
import { Model } from "mongoose";
import { User, UserDocument, UserRole } from "../../users/schemas/user.schema";
import { NotificationsService } from "../../notifications/notifications.service";
import {
  NotificationType,
  NotificationPriority,
} from "../../notifications/schemas/notification.schema";
import { getMongoDb } from "../../auth/better-auth";
import { ObjectId } from "mongodb";
import { maskEmail, sanitizeForLog } from "../../common/utils/log-redact.util";
import { parsePositiveInt } from "../../common/utils/pagination.util";
import { KvCacheService } from "../../kv/kv-cache.service";
import { BirdContactService } from "../../bird/bird-contact.service";
import { BirdRealtimeService } from "../../bird/bird-realtime.service";

const DELETION_LIST_PROJECTION =
  "email role membershipLevel accountDeletionRequestedAt createdAt profile.datos-personales.primerNombre profile.datos-personales.primerApellido";

@Injectable()
export class AdminSettingsService {
  private readonly logger = new Logger(AdminSettingsService.name);

  constructor(
    @InjectModel(User.name) private readonly userModel: Model<UserDocument>,
    private readonly notificationsService: NotificationsService,
    @Optional() private readonly kvCache?: KvCacheService,
    @Optional() private readonly birdContactService?: BirdContactService,
    @Optional() private readonly birdRealtimeService?: BirdRealtimeService,
  ) {}

  async listDeletionRequests(
    callerRole?: string,
    page?: string | number,
    limit?: string | number,
  ) {
    const parsedPage = parsePositiveInt(page, 1, 1000);
    const parsedLimit = parsePositiveInt(limit, 50, 100);
    const skip = (parsedPage - 1) * parsedLimit;

    const filter: Record<string, unknown> = { accountDeletionRequested: true };
    if ((callerRole || "").toLowerCase() !== String(UserRole.SUPERADMIN)) {
      filter.role = { $ne: UserRole.SUPERADMIN };
    }

    const [users, total] = await Promise.all([
      this.userModel
        .find(filter)
        .select(DELETION_LIST_PROJECTION)
        .sort({ accountDeletionRequestedAt: -1 })
        .skip(skip)
        .limit(parsedLimit)
        .lean() as unknown as Promise<
        {
          _id: { toString(): string };
          email: string;
          role: string;
          membershipLevel?: string | null;
          accountDeletionRequestedAt?: Date | null;
          profile?: Record<string, Record<string, unknown>>;
          createdAt?: Date;
        }[]
      >,
      this.userModel.countDocuments(filter),
    ]);

    return {
      count: users.length,
      total,
      page: parsedPage,
      limit: parsedLimit,
      requests: users.map((u) => ({
        userId: String(u._id),
        email: u.email,
        role: u.role,
        membershipLevel: u.membershipLevel,
        requestedAt: u.accountDeletionRequestedAt,
        createdAt: u.createdAt,
        primerNombre:
          (u.profile?.["datos-personales"] as Record<string, unknown>)
            ?.primerNombre ?? "",
        primerApellido:
          (u.profile?.["datos-personales"] as Record<string, unknown>)
            ?.primerApellido ?? "",
      })),
    };
  }

  private async assertDeletionAllowed(user: {
    role?: string;
    accountDeletionRequested?: boolean;
  }): Promise<void> {
    if (!user.accountDeletionRequested) {
      throw new BadRequestException(
        "Este usuario no ha solicitado eliminacion",
      );
    }

    if ((user.role as UserRole) === UserRole.SUPERADMIN) {
      throw new BadRequestException(
        "No se puede eliminar una cuenta de Superadministrador desde este módulo.",
      );
    }

    // ADM-17: Prevent deleting the last admin account
    if ((user.role as UserRole) === UserRole.ADMIN) {
      const adminCount = await this.userModel.countDocuments({
        role: UserRole.ADMIN,
      });
      if (adminCount <= 1) {
        throw new BadRequestException(
          "No se puede eliminar la última cuenta de administrador",
        );
      }
    }
  }

  private async deleteBetterAuthUserRecords(
    betterAuthId?: string,
  ): Promise<void> {
    const cleanId = betterAuthId?.trim();
    if (!cleanId) {
      return;
    }

    const db = getMongoDb();
    try {
      const userFilters: (string | ObjectId)[] = [cleanId];
      const idFilters: Record<string, unknown>[] = [{ id: cleanId }];
      if (ObjectId.isValid(cleanId)) {
        const oid = new ObjectId(cleanId);
        userFilters.push(oid);
        idFilters.push({ _id: oid });
      }

      await db.collection("user").deleteOne({ $or: idFilters });
      await Promise.all([
        db.collection("session").deleteMany({ userId: { $in: userFilters } }),
        db.collection("account").deleteMany({ userId: { $in: userFilters } }),
        db.collection("passkey").deleteMany({ userId: { $in: userFilters } }),
        db.collection("twoFactor").deleteMany({ userId: { $in: userFilters } }),
      ]);
    } catch (err) {
      this.logger.error(
        `Failed to delete better-auth data: ${err instanceof Error ? err.message : String(err)}`,
      );
      throw new BadRequestException(
        "No se pudo eliminar completamente la cuenta de autenticación. Intenta de nuevo.",
      );
    }
  }

  private async redactUserCollections(userId: string): Promise<void> {
    const db = getMongoDb();
    const userIdFilter = {
      userId: {
        $in: [
          userId,
          ...(ObjectId.isValid(userId) ? [new ObjectId(userId)] : []),
        ],
      },
    };

    try {
      await db.collection("transactions").updateMany(
        { userId },
        {
          $set: { webhookEvents: [] },
          $unset: {
            payerEmail: "",
            "companionData.fullName": "",
            "companionData.documentId": "",
            "companionData.phone": "",
            "companionData.email": "",
          },
        },
      );
      await db.collection("membershiptransactions").updateMany(
        { userId },
        {
          $set: { webhookEvents: [] },
          $unset: { payerEmail: "" },
        },
      );
      await db
        .collection("eventregistrations")
        .updateMany(
          { userId },
          { $set: { companionData: null, waiverAcceptedIp: null } },
        );
      await db
        .collection("courseenrollments")
        .updateMany({ userId }, { $set: { certificateId: null } });
      await db.collection("arpharequests").updateMany(
        { userId },
        {
          $set: {
            location: "[redacted]",
            coordinates: null,
            description: null,
            comment: null,
          },
        },
      );
      await db.collection("orders").updateMany(
        { userId },
        {
          $unset: {
            shippingAddress: "",
            shippingDestination: "",
            customerEmail: "",
            customerPhone: "",
          },
        },
      );
      await db.collection("shipping_quotations").deleteMany(userIdFilter);
      await db.collection("shipments").updateMany(userIdFilter, {
        $set: {
          recipientPiiEncrypted: null,
          recipientSummary: null,
          internalNotes: [],
        },
      });
      await db.collection("notifications").deleteMany({ userId });
      await db
        .collection("servicecredittransactions")
        .updateMany(
          { userId },
          { $set: { description: "[redacted on account deletion]" } },
        );
      await db.collection("customer_tickets").updateMany(
        { "customer.userId": userId },
        {
          $set: {
            "customer.name": "[usuario eliminado]",
            "customer.email": "[redacted]",
          },
          $unset: {
            "customer.phone": "",
            "customer.birdContactId": "",
          },
        },
      );
      await db.collection("customer_tickets").updateMany(
        { "customer.userId": userId, messages: { $type: "array", $ne: [] } },
        {
          $set: {
            "messages.$[].senderName": "[redacted]",
            "messages.$[].senderEmail": null,
          },
        },
      );
      await db.collection("garage_motorcycles").deleteMany(userIdFilter);
      await db.collection("garage_maintenance_logs").deleteMany(userIdFilter);
      await db.collection("garage_odometer_logs").deleteMany(userIdFilter);
      await db.collection("garage_fuel_logs").deleteMany(userIdFilter);
      await db.collection("rider_trips").deleteMany(userIdFilter);
      await db.collection("rider_saved_places").deleteMany(userIdFilter);
      await db.collection("sura_quotes").deleteMany(userIdFilter);
      await db.collection("sura_quote_quotas").deleteMany(userIdFilter);
      await db.collection("sura_policy_issuances").updateMany(userIdFilter, {
        $set: {
          vehiclePiiEncrypted: null,
          partiesPiiEncrypted: null,
          platePreview: null,
          vehicleSummary: null,
          policyNumber: null,
          suraMessage: null,
          impedimentos: [],
          statusHistory: [],
          internalNotes: [],
        },
      });

      // SEC-08: Purge deleted user from active/historical convoys and promote/deactivate groups cleanly
      const userConvoys = await db
        .collection("convoy_groups")
        .find({
          $or: [
            { "members.userId": userId },
            { "livePositions.userId": userId },
          ],
        })
        .toArray();
      for (const convoy of userConvoys) {
        const remainingMembers = (
          (convoy.members as Array<{ userId?: string; role?: string }>) ?? []
        ).filter((m) => m.userId !== userId);
        const remainingPositions = (
          (convoy.livePositions as Array<{ userId?: string }>) ?? []
        ).filter((p) => p.userId !== userId);
        const currentLeader =
          typeof convoy.leaderUserId === "string" ? convoy.leaderUserId : "";
        const nextLeader =
          remainingMembers.length > 0 && currentLeader === userId
            ? (remainingMembers[0].userId ?? "")
            : currentLeader;
        if (remainingMembers.length > 0 && currentLeader === userId) {
          remainingMembers[0] = { ...remainingMembers[0], role: "leader" };
        }
        await db.collection("convoy_groups").updateOne(
          { _id: convoy._id },
          {
            $set: {
              members: remainingMembers,
              livePositions: remainingPositions,
              leaderUserId: nextLeader,
              isActive:
                remainingMembers.length > 0 ? Boolean(convoy.isActive) : false,
            },
          },
        );
      }
      await db.collection("savingsplans").updateMany(userIdFilter, {
        $unset: { "extensionRequest.reason": "" },
      });
      await db.collection("savingsrefundrequests").updateMany(userIdFilter, {
        $set: {
          bankDetails: {
            bankName: "[redacted]",
            accountType: "[redacted]",
            accountNumber: "[redacted]",
            accountHolderName: "[redacted]",
            identificationType: "[redacted]",
            identificationNumber: "[redacted]",
          },
        },
      });
      await db.collection("savingsrefundrequests").updateMany(
        { ...userIdFilter, legalEscalation: { $type: "object" } },
        {
          $set: {
            "legalEscalation.userStatement": "[redacted]",
          },
        },
      );
      await db.collection("savingsrefundrequests").updateMany(
        { ...userIdFilter, appeals: { $type: "array", $ne: [] } },
        {
          $set: {
            "appeals.$[].userExplanation": "[redacted]",
          },
        },
      );
    } catch (err) {
      this.logger.error(
        `approveDeletion: PII redaction partial failure for userId=${userId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  async approveDeletion(userId: string, actorId: string) {
    const user = await this.userModel.findById(userId).lean();
    if (!user) throw new NotFoundException("Usuario no encontrado");

    await this.assertDeletionAllowed(user);
    await this.deleteBetterAuthUserRecords(user.betterAuthId);
    await this.redactUserCollections(userId);

    await this.userModel.deleteOne({ _id: userId });
    if (user.betterAuthId && this.kvCache) {
      await this.kvCache
        .delete(`user:ba:${user.betterAuthId}`, true)
        .catch(() => {});
    }
    await this.cleanupExternalBirdState(user, userId);

    this.logger.log(
      `Account permanently deleted by admin: userId=${sanitizeForLog(userId)} email=${maskEmail(user.email)} actor=${sanitizeForLog(actorId)}`,
    );
    return { success: true, message: "Cuenta eliminada permanentemente" };
  }

  private async cleanupExternalBirdState(
    user: { birdContactId?: string | null; betterAuthId?: string | null },
    userId: string,
  ): Promise<void> {
    try {
      if (user.birdContactId && this.birdContactService) {
        await this.birdContactService.deleteContact(user.birdContactId);
      }
      if (
        user.betterAuthId &&
        this.birdRealtimeService?.isRealtimeConfigured()
      ) {
        await this.birdRealtimeService.disconnectMember(user.betterAuthId);
      }
    } catch (err) {
      this.logger.warn(
        `approveDeletion: Bird CRM/Realtime cleanup warning for userId=${userId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  async rejectDeletion(userId: string, actorId = "", callerRole?: string) {
    const user = await this.userModel.findById(userId);
    if (!user) throw new NotFoundException("Usuario no encontrado");
    if (
      (user.role as UserRole) === UserRole.SUPERADMIN &&
      (callerRole || "").toLowerCase() !== String(UserRole.SUPERADMIN)
    ) {
      throw new ForbiddenException(
        "No puedes actuar sobre solicitudes de una cuenta de Superadministrador.",
      );
    }
    if (!user.accountDeletionRequested) {
      throw new BadRequestException(
        "Este usuario no ha solicitado eliminacion",
      );
    }

    user.accountDeletionRequested = false;
    user.accountDeletionRequestedAt = null;
    await user.save();
    if (user.betterAuthId && this.kvCache) {
      await this.kvCache
        .delete(`user:ba:${user.betterAuthId}`, true)
        .catch(() => {});
    }

    try {
      await this.notificationsService.create({
        userId,
        type: NotificationType.ACCOUNT_DELETION_REJECTED,
        title: "Solicitud de eliminacion rechazada",
        message:
          "Un administrador ha revisado tu solicitud de eliminacion de cuenta y no se ha aprobado. Tu cuenta sigue activa.",
        priority: NotificationPriority.HIGH,
        metadata: { adminAction: true, deletionRejected: true },
      });
    } catch {
      // notifications may fail if user has no notification schema
    }

    this.logger.log(
      `Account deletion rejected by admin: userId=${sanitizeForLog(userId)} actor=${sanitizeForLog(actorId)}`,
    );
    return { success: true, message: "Solicitud rechazada, cuenta reactivada" };
  }
}
