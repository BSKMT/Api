import {
  Injectable,
  Logger,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
} from "@nestjs/common";
import { InjectModel } from "@nestjs/mongoose";
import { Model, Types } from "mongoose";
import {
  User,
  UserDocument,
  UserRole,
  UserSubrole,
  CreditType,
  PartialPaymentCredit,
  FriendRequest,
  REQUIRED_PROFILE_SECTIONS,
} from "./schemas/user.schema";
import { executeCreateUser } from "./users-create.helper";
import * as credit from "./users-credit.helper";
import {
  executeEnsureOfficialNumber,
  executeUpdateProfileSection,
  executeDeleteProfileSection,
  isSectionValid,
} from "./users-profile.helper";
import {
  executeListUsers,
  executeFindStaffBySubroles,
} from "./users-query.helper";
import { KvCacheService } from "../kv/kv-cache.service";
import { BirdContactService } from "../bird/bird-contact.service";
import { maskUserId, sanitizeForLog } from "../common/utils/log-redact.util";

const STRICT_E164_REGEX = /^\+[1-9]\d{6,14}$/;
const OBJECT_ID_HEX_REGEX = /^[a-fA-F0-9]{24}$/;

@Injectable()
export class UsersService {
  private readonly logger = new Logger(UsersService.name);

  constructor(
    @InjectModel(User.name) private readonly userModel: Model<UserDocument>,
    private readonly kvCache: KvCacheService,
    private readonly birdContactService?: BirdContactService,
  ) {}

  async invalidateUserCache(betterAuthId?: string | null): Promise<void> {
    if (!betterAuthId) return;
    await this.kvCache.delete(`user:ba:${betterAuthId}`, true).catch(() => {});
  }

  async findByEmail(email: string): Promise<UserDocument | null> {
    return this.userModel.findOne({ email: email.toLowerCase() }).lean();
  }

  async findById(
    id: string,
    projection?: string,
  ): Promise<UserDocument | null> {
    const query = this.userModel.findById(id);
    if (projection) {
      query.select(projection);
    }
    return query.lean();
  }

  async findByBetterAuthId(betterAuthId: string): Promise<UserDocument | null> {
    return this.userModel.findOne({ betterAuthId }).lean();
  }

  async findByPhone(phone: string): Promise<UserDocument | null> {
    if (typeof phone !== "string") return null;
    const trimmed = phone.trim();
    const raw = trimmed.replace(/\D/g, "");
    if (raw.length < 7) return null;
    const last10 = raw.slice(-10);
    return this.userModel
      .findOne({
        $or: [
          { phone: trimmed },
          { pendingPhone: trimmed },
          { "profile.contacto.celular": trimmed },
          { "profile.contacto.celular": last10 },
          { phone: last10 },
        ],
      })
      .lean();
  }

  async findByVerifiedPhone(e164Phone: string): Promise<UserDocument | null> {
    if (typeof e164Phone !== "string") return null;
    const normalized = e164Phone.trim();
    if (!STRICT_E164_REGEX.test(normalized)) return null;
    return this.userModel
      .findOne({
        phone: normalized,
        phoneVerified: true,
      })
      .lean();
  }

  async findByMemberNumber(
    numeroMiembro: string,
  ): Promise<UserDocument | null> {
    return this.userModel
      .findOne({ "profile.membresia-ecosistema.numeroMiembro": numeroMiembro })
      .lean();
  }

  async ensureOfficialNumber(
    user: UserDocument | Record<string, unknown>,
  ): Promise<string> {
    return executeEnsureOfficialNumber(this.userModel, user);
  }

  async addFriendRequest(
    targetUserId: string,
    request: FriendRequest,
  ): Promise<boolean> {
    const res = await this.userModel.updateOne(
      {
        _id: targetUserId,
        "friendRequests.29": { $exists: false },
        friendRequests: {
          $not: {
            $elemMatch: {
              fromUserId: request.fromUserId,
              status: { $in: ["pending", "accepted"] },
            },
          },
        },
      },
      { $push: { friendRequests: request } },
    );
    return res.modifiedCount > 0;
  }

  async respondToFriendRequest(
    userId: string,
    requestId: string,
    status: "accepted" | "declined",
  ): Promise<void> {
    if (
      !OBJECT_ID_HEX_REGEX.test(requestId) ||
      !Types.ObjectId.isValid(requestId)
    ) {
      throw new BadRequestException("ID de solicitud inválido");
    }
    const res = await this.userModel.updateOne(
      {
        _id: userId,
        friendRequests: {
          $elemMatch: {
            _id: new Types.ObjectId(requestId),
            status: "pending",
          },
        },
      },
      { $set: { "friendRequests.$.status": status } },
    );
    if (res.matchedCount === 0) {
      throw new NotFoundException(
        "Solicitud de amistad no encontrada o ya procesada",
      );
    }
  }

  async create(betterAuthId: string, email: string): Promise<UserDocument> {
    const user = await executeCreateUser(this.userModel, betterAuthId, email);
    this.birdContactService?.syncUser(user).catch(() => {});
    return user;
  }

  async updateProfileSection(
    userId: string,
    sectionId: string,
    sectionData: Record<string, unknown>,
  ): Promise<UserDocument> {
    const saved = await executeUpdateProfileSection(
      this.userModel,
      userId,
      sectionId,
      sectionData,
    );
    this.birdContactService?.syncUser(saved).catch(() => {});
    return saved;
  }

  async acceptLegalConsent(userId: string): Promise<UserDocument> {
    const user = await this.userModel.findById(userId);
    if (!user) {
      throw new NotFoundException("Usuario no encontrado");
    }
    user.legalConsentAccepted = true;
    const saved = await user.save();
    this.birdContactService?.syncUser(saved).catch(() => {});
    return saved;
  }

  async deleteProfileSection(
    userId: string,
    sectionId: string,
  ): Promise<UserDocument> {
    return executeDeleteProfileSection(this.userModel, userId, sectionId);
  }

  async activateMembership(
    userId: string,
    startDate: Date,
    expiryDate: Date,
    paymentPlan: string,
  ): Promise<UserDocument> {
    const saved = await credit.executeActivateMembership(
      this.userModel,
      userId,
      startDate,
      expiryDate,
      paymentPlan,
    );
    await this.invalidateUserCache(saved.betterAuthId);
    this.birdContactService?.syncUser(saved).catch(() => {});
    return saved;
  }

  async updateInstallmentsPaid(userId: string, count: number): Promise<void> {
    return credit.executeUpdateInstallmentsPaid(this.userModel, userId, count);
  }

  async incrementInstallmentsPaid(userId: string): Promise<number> {
    return credit.executeIncrementInstallmentsPaid(this.userModel, userId);
  }

  async updateMembershipRenewal(
    userId: string,
    renewalCount: number,
  ): Promise<void> {
    return credit.executeUpdateMembershipRenewal(
      this.userModel,
      userId,
      renewalCount,
    );
  }

  async incrementRenewalInstallmentsPaid(userId: string): Promise<number> {
    return credit.executeIncrementRenewalInstallmentsPaid(
      this.userModel,
      userId,
    );
  }

  async updatePartialPaymentCredit(
    userId: string,
    c: PartialPaymentCredit,
  ): Promise<void> {
    return credit.executeUpdatePartialPaymentCredit(this.userModel, userId, c);
  }

  async updatePartialPaymentCreditIfType(
    userId: string,
    expectedType: CreditType,
    newCredit: PartialPaymentCredit,
  ): Promise<boolean> {
    return credit.executeUpdatePartialPaymentCreditIfType(
      this.userModel,
      userId,
      expectedType,
      newCredit,
    );
  }

  async incrementPartialPaymentCreditUsedAmount(
    userId: string,
    increment: number,
    expectedUsedAmount: number,
    expectedType?: CreditType,
  ): Promise<UserDocument | null> {
    return credit.executeIncrementPartialPaymentCreditUsedAmount(
      this.userModel,
      userId,
      increment,
      expectedUsedAmount,
      expectedType,
    );
  }

  async createPartialPaymentCredit(
    userId: string,
    amount: number,
    installmentsPaid: number,
  ): Promise<void> {
    return credit.executeCreatePartialPaymentCredit(
      this.userModel,
      userId,
      amount,
      installmentsPaid,
    );
  }

  async clearPartialPaymentCredit(userId: string): Promise<void> {
    return credit.executeClearPartialPaymentCredit(this.userModel, userId);
  }

  async revertPartialPaymentCredit(
    userId: string,
    amount: number,
  ): Promise<boolean> {
    return credit.executeRevertPartialPaymentCredit(
      this.userModel,
      userId,
      amount,
    );
  }

  async updateSubrol(
    userId: string,
    subrol: UserSubrole | string | null,
    actorId?: string,
    actorRole?: string,
  ): Promise<UserDocument> {
    const user = await this.userModel.findById(userId);
    if (!user) {
      throw new NotFoundException("Usuario no encontrado");
    }
    const targetRole = user.role as UserRole;
    if (targetRole === UserRole.SUPERADMIN) {
      throw new ForbiddenException(
        "No se puede modificar el subrol de una cuenta de Superadministrador.",
      );
    }
    if (
      targetRole === UserRole.ADMIN &&
      actorRole !== (UserRole.SUPERADMIN as string)
    ) {
      throw new ForbiddenException(
        "Solo un Superadministrador puede modificar el subrol de una cuenta de Administrador.",
      );
    }
    const previousSubrol = user.subrol ?? null;
    user.subrol = subrol ?? null;
    const saved = await user.save();
    await this.invalidateUserCache(user.betterAuthId);
    this.logger.log(
      `Subrol actualizado para usuario ${maskUserId(userId)} por actor ${maskUserId(actorId ?? "unknown")}: ${sanitizeForLog(String(previousSubrol ?? "none"))} -> ${sanitizeForLog(String(user.subrol ?? "none"))}`,
    );
    this.birdContactService?.syncUser(saved).catch(() => {});
    return saved;
  }

  async saveProfileMotorcycleSection(
    userId: string,
    motoProfile: Record<string, unknown>,
  ): Promise<UserDocument> {
    const user = await this.userModel.findById(userId);
    if (!user) {
      throw new NotFoundException("Usuario no encontrado.");
    }
    const profile = user.profile ?? {};
    profile["motocicleta"] = motoProfile;
    user.profile = profile;

    const isComplete = isSectionValid(
      "motocicleta",
      motoProfile,
      Boolean(user.identityVerified),
    );
    const completedSections = [...(user.completedSections ?? [])];
    if (isComplete && !completedSections.includes("motocicleta")) {
      completedSections.push("motocicleta");
    }
    user.completedSections = completedSections;
    user.profileCompleted =
      REQUIRED_PROFILE_SECTIONS.every((s) => completedSections.includes(s)) &&
      Boolean(user.identityVerified);

    user.markModified("profile");
    const saved = await user.save();
    await this.invalidateUserCache(saved.betterAuthId);
    this.birdContactService?.syncUser(saved).catch(() => {});
    return saved;
  }

  async listUsers(filters: {
    search?: string;
    role?: string;
    subrol?: string;
    limit?: number;
    page?: number;
    excludeSuperAdmin?: boolean;
  }) {
    return executeListUsers(this.userModel, filters);
  }

  async findStaffBySubroles(subroles: string[]) {
    return executeFindStaffBySubroles(this.userModel, subroles);
  }
}
