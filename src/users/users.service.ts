import { Injectable, Logger, NotFoundException } from "@nestjs/common";
import { InjectModel } from "@nestjs/mongoose";
import { Model } from "mongoose";
import {
  User,
  UserDocument,
  UserSubrole,
  CreditType,
  PartialPaymentCredit,
  FriendRequest,
} from "./schemas/user.schema";
import { executeCreateUser } from "./users-create.helper";
import * as credit from "./users-credit.helper";
import {
  executeEnsureOfficialNumber,
  executeUpdateProfileSection,
  executeDeleteProfileSection,
} from "./users-profile.helper";
import {
  executeListUsers,
  executeFindStaffBySubroles,
} from "./users-query.helper";
import {
  executeAddFriendRequest,
  executeFindByPhone,
  executeFindByVerifiedPhone,
  executeRespondToFriendRequest,
  executeSaveProfileMotorcycleSection,
  executeUpdateSubrol,
} from "./users-social.helper";
import { KvCacheService } from "../kv/kv-cache.service";
import { BirdContactService } from "../bird/bird-contact.service";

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
    return executeFindByPhone(this.userModel, phone);
  }

  async findByVerifiedPhone(e164Phone: string): Promise<UserDocument | null> {
    return executeFindByVerifiedPhone(this.userModel, e164Phone);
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
    return executeAddFriendRequest(this.userModel, targetUserId, request);
  }

  async respondToFriendRequest(
    userId: string,
    requestId: string,
    status: "accepted" | "declined",
  ): Promise<void> {
    return executeRespondToFriendRequest(
      this.userModel,
      userId,
      requestId,
      status,
    );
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
    const saved = await executeUpdateSubrol(
      this.userModel,
      this.logger,
      userId,
      subrol,
      actorId,
      actorRole,
    );
    await this.invalidateUserCache(saved.betterAuthId);
    this.birdContactService?.syncUser(saved).catch(() => {});
    return saved;
  }

  async saveProfileMotorcycleSection(
    userId: string,
    motoProfile: Record<string, unknown>,
  ): Promise<UserDocument> {
    const saved = await executeSaveProfileMotorcycleSection(
      this.userModel,
      userId,
      motoProfile,
    );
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
