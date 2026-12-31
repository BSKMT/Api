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
import { maskEmail, sanitizeForLog } from "../../common/utils/log-redact.util";
import { parsePositiveInt } from "../../common/utils/pagination.util";
import { KvCacheService } from "../../kv/kv-cache.service";
import { BirdContactService } from "../../bird/bird-contact.service";
import { BirdRealtimeService } from "../../bird/bird-realtime.service";
import {
  deleteBetterAuthUserRecords,
  redactUserCollections,
} from "./admin-settings-deletion.helpers";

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

  async approveDeletion(userId: string, actorId: string) {
    const user = await this.userModel.findById(userId).lean();
    if (!user) throw new NotFoundException("Usuario no encontrado");

    await this.assertDeletionAllowed(user);
    await deleteBetterAuthUserRecords(user.betterAuthId, this.logger);
    await redactUserCollections(userId, this.logger);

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
