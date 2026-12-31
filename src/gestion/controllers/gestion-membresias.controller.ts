import {
  Controller,
  Get,
  Post,
  Param,
  Query,
  Req,
  UseGuards,
  HttpCode,
  HttpStatus,
  NotFoundException,
  BadRequestException,
  Optional,
  Logger,
} from "@nestjs/common";
import { InjectModel } from "@nestjs/mongoose";
import { Throttle } from "@nestjs/throttler";
import { Model } from "mongoose";
import type { Request } from "express";
import { SessionGuard } from "../../auth/session.guard";
import { GestionGuard } from "../../common/guards/gestion.guard";
import { RequireSubroles } from "../../common/decorators/subroles.decorator";
import {
  User,
  UserDocument,
  UserSubrole,
} from "../../users/schemas/user.schema";
import { ParseObjectIdPipe } from "../../common/pipes/parse-object-id.pipe";
import { parsePositiveInt } from "../../common/utils/pagination.util";
import { maskUserId } from "../../common/utils/log-redact.util";
import { KvCacheService } from "../../kv/kv-cache.service";
import {
  SecurityAuditService,
  AuditSeverity,
} from "../../common/audit/security-audit.service";
import {
  MEMBERS_LIST_SELECT,
  PENDING_VERIFICATIONS_SELECT,
  assertEligibleForManualKyc,
  buildManualKycRecord,
  buildMemberScopeFilter,
  buildMembersListFilter,
  extractManualKycDetails,
  recomputeProfileSectionsForManualKyc,
} from "../services/gestion-membresias.helpers";

interface AuthenticatedRequest extends Request {
  user: {
    userId: string;
    email?: string;
    role?: string;
    subrol?: string | null;
  };
}

@Controller("gestion/membresias")
@UseGuards(SessionGuard, GestionGuard)
@RequireSubroles(UserSubrole.LIDER_MEMBRESIAS, UserSubrole.GESTOR_MEMBRESIAS)
export class GestionMembresiasController {
  private readonly logger = new Logger(GestionMembresiasController.name);

  constructor(
    @InjectModel(User.name)
    private readonly userModel: Model<UserDocument>,
    @Optional() private readonly kvCache?: KvCacheService,
    @Optional() private readonly securityAudit?: SecurityAuditService,
  ) {}

  @Get("members")
  async listMembers(
    @Req() req: AuthenticatedRequest,
    @Query("search") search?: unknown,
    @Query("limit") limit?: unknown,
    @Query("page") page?: unknown,
  ) {
    const filter = buildMembersListFilter(req.user.role, search);

    const lim = parsePositiveInt(limit, 25, 100);
    const pg = parsePositiveInt(page, 1, 10000);
    const skip = (pg - 1) * lim;

    // F-09 / AUD-M07: Strict projection of only required personal/membership subfields
    const [members, total] = await Promise.all([
      this.userModel
        .find(filter)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(lim)
        .select(MEMBERS_LIST_SELECT)
        .lean(),
      this.userModel.countDocuments(filter),
    ]);

    return {
      members,
      total,
      page: pg,
      limit: lim,
      totalPages: Math.ceil(total / lim),
    };
  }

  @Get("verifications")
  async listPendingVerifications(@Req() req: AuthenticatedRequest) {
    const scopeFilter = buildMemberScopeFilter(req.user.role);
    const pending = await this.userModel
      .find({
        ...scopeFilter,
        identityVerified: false,
        emailVerified: true,
        isActive: { $ne: false },
        accountDeletionRequested: { $ne: true },
        "profile.datos-personales.primerNombre": { $exists: true, $ne: "" },
        "profile.datos-personales.primerApellido": { $exists: true, $ne: "" },
      })
      .sort({ updatedAt: -1 })
      .limit(50)
      .select(PENDING_VERIFICATIONS_SELECT)
      .lean();

    return { pending };
  }

  @RequireSubroles(UserSubrole.LIDER_MEMBRESIAS)
  @Throttle({ default: { ttl: 60000, limit: 5 } })
  @Post("verify/:id")
  @HttpCode(HttpStatus.OK)
  async verifyIdentity(
    @Param("id", ParseObjectIdPipe) id: string,
    @Req() req: AuthenticatedRequest,
  ) {
    // F-09: Bloquear que un gestor se auto-verifique
    if (id === req.user.userId) {
      throw new BadRequestException(
        "Conflicto de interés: no puedes verificar tu propia identidad.",
      );
    }

    const user = await this.userModel.findById(id);
    if (!user) {
      throw new NotFoundException("Usuario no encontrado");
    }

    assertEligibleForManualKyc(user);
    const details = extractManualKycDetails(user);

    const duplicateVerified = await this.userModel
      .findOne({
        _id: { $ne: user._id },
        identityVerified: true,
        "identityVerification.documentNumber": details.docNumber,
      })
      .lean();
    if (duplicateVerified) {
      throw new BadRequestException(
        "Este número de documento ya se encuentra verificado en otra cuenta.",
      );
    }

    user.identityVerified = true;
    user.identityVerifiedAt = new Date();
    user.identityVerification = buildManualKycRecord(
      user.identityVerification,
      details,
      req.user.userId,
    );

    recomputeProfileSectionsForManualKyc(user);
    try {
      await user.save();
    } catch (err: unknown) {
      if ((err as { code?: number })?.code === 11000) {
        throw new BadRequestException(
          "Este número de documento ya se encuentra verificado en otra cuenta.",
        );
      }
      throw err;
    }

    if (user.betterAuthId && this.kvCache) {
      await this.kvCache.delete(`user:ba:${user.betterAuthId}`, true);
    }

    if (this.securityAudit) {
      await this.securityAudit.recordEvent({
        requestId:
          (req.headers?.["x-request-id"] as string | undefined) || "manual-kyc",
        eventType: "MANUAL_IDENTITY_VERIFICATION",
        severity: AuditSeverity.WARN,
        clientIp: req.ip || "unknown",
        method: req.method || "POST",
        path:
          req.originalUrl || req.url || `/api/gestion/membresias/verify/${id}`,
        statusCode: HttpStatus.OK,
        userId: req.user.userId,
        userAgent: req.headers?.["user-agent"] ?? null,
        details: {
          verifiedUserId: String(user._id),
          verificationMethod: "manual_gestion",
        },
      });
    }

    this.logger.log(
      `Identity manually verified for user ${maskUserId(id)} by gestor ${maskUserId(req.user.userId)}`,
    );

    return {
      success: true,
      message: "Identidad verificada exitosamente por el gestor de membresías",
      userId: user._id,
    };
  }
}
