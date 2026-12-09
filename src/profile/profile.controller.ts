import {
  Controller,
  Get,
  Put,
  Patch,
  Delete,
  Post,
  Body,
  Req,
  Param,
  UseGuards,
} from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import type { Request } from "express";
import { SessionGuard } from "../auth/session.guard";
import { UsersService } from "../users/users.service";
import { UpdateProfileSectionDto } from "./dto/update-profile-section.dto";
import { DeleteProfileSectionDto } from "./dto/delete-profile-section.dto";
import {
  InitiatePhoneVerifyDto,
  CheckPhoneVerifyDto,
  InitiateEmailChangeDto,
  CheckEmailChangeDto,
} from "./dto/verify-channel.dto";
import { IsIn } from "class-validator";
import { ChannelVerificationService } from "./channel-verification.service";
import { GarageService } from "../garage/garage.service";
import { IdentityVerificationService } from "./identity-verification.service";
import { VerifyProfileMotorcycleDto } from "./dto/verify-profile-motorcycle.dto";
import { REQUIRED_PROFILE_SECTIONS } from "../users/schemas/user.schema";
import { getCertifiedOptionalPersonalFields } from "../users/users-profile.helper";
import { ParseObjectIdPipe } from "../common/pipes/parse-object-id.pipe";

export class RespondFriendRequestDto {
  @IsIn(["accepted", "declined"])
  status!: "accepted" | "declined";
}

interface AuthenticatedRequest extends Request {
  user: { userId: string; sessionToken?: string };
}

@Controller("profile")
@UseGuards(SessionGuard)
export class ProfileController {
  constructor(
    private readonly usersService: UsersService,
    private readonly verificationService: ChannelVerificationService,
    private readonly garageService: GarageService,
    private readonly identityVerificationService: IdentityVerificationService,
  ) {}

  @Post("motorcycle/verify")
  @Throttle({ default: { ttl: 60000, limit: 10 } })
  async verifyMotorcycle(
    @Req() req: AuthenticatedRequest,
    @Body() dto: VerifyProfileMotorcycleDto,
  ) {
    return this.garageService.verifyAndSyncProfileMotorcycle(
      req.user.userId,
      dto,
    );
  }

  @Post("driver-license/verify")
  @Throttle({ default: { ttl: 60000, limit: 6 } })
  async verifyDriverLicense(@Req() req: AuthenticatedRequest) {
    return this.identityVerificationService.verifyDriverLicense(
      req.user.userId,
    );
  }

  @Get()
  async getProfile(@Req() req: AuthenticatedRequest) {
    const { userId } = req.user;
    const fullUser = await this.usersService.findById(userId);
    if (!fullUser)
      return {
        profile: {},
        completedSections: [],
        profileCompleted: false,
        totalSections: REQUIRED_PROFILE_SECTIONS.length,
        identityVerified: false,
        identityCertifiedFields: [],
      };

    return {
      profile: fullUser.profile ?? {},
      completedSections: fullUser.completedSections ?? [],
      profileCompleted: fullUser.profileCompleted,
      totalSections: REQUIRED_PROFILE_SECTIONS.length,
      membershipLevel: fullUser.membershipLevel,
      role: fullUser.role,
      email: fullUser.email,
      emailVerified: fullUser.emailVerified ?? false,
      identityVerified: fullUser.identityVerified ?? false,
      identityCertifiedFields: getCertifiedOptionalPersonalFields(
        fullUser.identityVerification,
        fullUser.profile?.["datos-personales"],
      ),
      phone: fullUser.phone ?? null,
      phoneVerified: fullUser.phoneVerified ?? false,
      pendingPhone: fullUser.pendingPhone ?? null,
      pendingEmail: fullUser.pendingEmail ?? null,
      legalConsentAccepted: fullUser.legalConsentAccepted ?? false,
    };
  }

  @Post("legal-consent")
  @Throttle({ default: { ttl: 60000, limit: 5 } })
  async acceptLegalConsent(@Req() req: AuthenticatedRequest) {
    const { userId } = req.user;
    const updated = await this.usersService.acceptLegalConsent(userId);
    return { legalConsentAccepted: updated.legalConsentAccepted };
  }

  @Put()
  async updateSection(
    @Req() req: AuthenticatedRequest,
    @Body() dto: UpdateProfileSectionDto,
  ) {
    const { userId } = req.user;
    const updated = await this.usersService.updateProfileSection(
      userId,
      dto.sectionId,
      dto.data,
    );
    return {
      sectionId: dto.sectionId,
      completedSections: updated.completedSections,
      profileCompleted: updated.profileCompleted,
      identityVerified: updated.identityVerified ?? false,
      identityCertifiedFields: getCertifiedOptionalPersonalFields(
        updated.identityVerification,
        updated.profile?.["datos-personales"],
      ),
    };
  }

  @Patch()
  async patchSection(
    @Req() req: AuthenticatedRequest,
    @Body() dto: UpdateProfileSectionDto,
  ) {
    return this.updateSection(req, dto);
  }

  @Delete()
  async deleteSection(
    @Req() req: AuthenticatedRequest,
    @Body() dto: DeleteProfileSectionDto,
  ) {
    const { userId } = req.user;
    const updated = await this.usersService.deleteProfileSection(
      userId,
      dto.sectionId,
    );
    return {
      sectionId: dto.sectionId,
      completedSections: updated.completedSections,
      profileCompleted: updated.profileCompleted,
    };
  }

  // ── Friend requests ─────────────────────────────────────────────────

  @Get("friend-requests")
  async getFriendRequests(@Req() req: AuthenticatedRequest) {
    const user = await this.usersService.findById(req.user.userId);
    if (!user) return { requests: [] };
    const pending = (user.friendRequests ?? []).filter(
      (r) => r.status === "pending",
    );
    return { requests: pending };
  }

  @Post("friend-requests/:requestId/respond")
  @Throttle({ default: { ttl: 60000, limit: 10 } })
  async respondToFriendRequest(
    @Req() req: AuthenticatedRequest,
    @Param("requestId", ParseObjectIdPipe) requestId: string,
    @Body() body: RespondFriendRequestDto,
  ) {
    if (!body?.status || !["accepted", "declined"].includes(body.status)) {
      return { message: "Estado invalido" };
    }
    await this.usersService.respondToFriendRequest(
      req.user.userId,
      requestId,
      body.status,
    );
    return {
      message: `Solicitud ${body.status === "accepted" ? "aceptada" : "rechazada"}`,
    };
  }

  // ── Phone (WhatsApp / SMS) verification ────────────────────────────

  @Post("verify-phone/initiate")
  @Throttle({ default: { ttl: 60000, limit: 3 } })
  async initiatePhoneVerification(
    @Req() req: AuthenticatedRequest,
    @Body() dto: InitiatePhoneVerifyDto,
  ) {
    await this.verificationService.initiatePhoneVerification(
      req.user.userId,
      dto.phone,
    );
    return {
      message: "Código de verificación enviado a tu WhatsApp.",
      phone: dto.phone,
    };
  }

  @Post("verify-phone/verify")
  @Throttle({ default: { ttl: 60000, limit: 10 } })
  async verifyPhone(
    @Req() req: AuthenticatedRequest,
    @Body() dto: CheckPhoneVerifyDto,
  ) {
    await this.verificationService.verifyPhone(
      req.user.userId,
      dto.phone,
      dto.code,
    );
    return {
      message: "Teléfono verificado correctamente vía WhatsApp.",
      phoneVerified: true,
      phone: dto.phone,
    };
  }

  // ── Email change verification ───────────────────────────────────────

  @Post("change-email/initiate")
  @Throttle({ default: { ttl: 60000, limit: 3 } })
  async initiateEmailChange(
    @Req() req: AuthenticatedRequest,
    @Body() dto: InitiateEmailChangeDto,
  ) {
    await this.verificationService.initiateEmailChange(
      req.user.userId,
      dto.newEmail,
    );
    return { message: "Codigo de verificacion enviado al nuevo correo" };
  }

  @Post("change-email/verify")
  @Throttle({ default: { ttl: 60000, limit: 10 } })
  async verifyEmailChange(
    @Req() req: AuthenticatedRequest,
    @Body() dto: CheckEmailChangeDto,
  ) {
    await this.verificationService.verifyEmailChange(
      req.user.userId,
      dto.newEmail,
      dto.code,
      req.user.sessionToken,
    );
    return { message: "Correo actualizado y verificado", emailVerified: true };
  }
}
