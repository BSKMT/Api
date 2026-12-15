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
  ForbiddenException,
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
  UserRole,
  UserSubrole,
  REQUIRED_PROFILE_SECTIONS,
} from "../../users/schemas/user.schema";
import { isSectionValid } from "../../users/users-profile.helper";
import { ParseObjectIdPipe } from "../../common/pipes/parse-object-id.pipe";
import { ensureString } from "../../common/utils/sanitize-query.util";
import { parsePositiveInt } from "../../common/utils/pagination.util";
import { maskUserId } from "../../common/utils/log-redact.util";
import { KvCacheService } from "../../kv/kv-cache.service";
import {
  SecurityAuditService,
  AuditSeverity,
} from "../../common/audit/security-audit.service";
import { mapDocumentType } from "../../profile/identity-verification-matcher";
import {
  normalizeRuntDocumentNumber,
  normalizeRuntDocumentType,
} from "../../verifik/verifik-runt.helpers";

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

  private buildMemberScopeFilter(callerRole?: string): Record<string, unknown> {
    // AUD-H08 / AUD-M07: Exclude staff and superadmin accounts from membership gestor listings.
    if (callerRole === (UserRole.SUPERADMIN as string)) {
      return {
        role: {
          $in: [
            UserRole.USER,
            UserRole.MEMBER,
            UserRole.GESTOR,
            UserRole.ADMIN,
            UserRole.SUPERADMIN,
          ],
        },
      };
    }
    if (callerRole === (UserRole.ADMIN as string)) {
      return {
        role: { $in: [UserRole.USER, UserRole.MEMBER, UserRole.GESTOR] },
      };
    }
    return {
      role: { $in: [UserRole.USER, UserRole.MEMBER] },
      subrol: null,
    };
  }

  @Get("members")
  async listMembers(
    @Req() req: AuthenticatedRequest,
    @Query("search") search?: unknown,
    @Query("limit") limit?: unknown,
    @Query("page") page?: unknown,
  ) {
    const filter: Record<string, unknown> = this.buildMemberScopeFilter(
      req.user.role,
    );

    const safeSearch = ensureString(search);
    if (safeSearch) {
      const cleanSearch = safeSearch.trim().slice(0, 100);
      if (cleanSearch) {
        const searchRegex = new RegExp(
          cleanSearch.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`),
          "i",
        );
        filter.$or = [
          { email: searchRegex },
          { "profile.datos-personales.primerNombre": searchRegex },
          { "profile.datos-personales.primerApellido": searchRegex },
          { "profile.membresia-ecosistema.numeroMiembro": searchRegex },
        ];
      }
    }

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
        .select(
          "_id email role subrol membershipLevel membershipStartDate membershipExpiryDate profile.datos-personales.primerNombre profile.datos-personales.segundoNombre profile.datos-personales.primerApellido profile.datos-personales.segundoApellido profile.datos-personales.tipoDocumento profile.datos-personales.numeroDocumento profile.membresia-ecosistema.numeroMiembro identityVerified phone createdAt",
        )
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
    const scopeFilter = this.buildMemberScopeFilter(req.user.role);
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
      .select(
        "_id email role subrol profile.datos-personales.primerNombre profile.datos-personales.segundoNombre profile.datos-personales.primerApellido profile.datos-personales.segundoApellido profile.datos-personales.tipoDocumento profile.datos-personales.numeroDocumento phone identityVerified createdAt",
      )
      .lean();

    return { pending };
  }

  private assertEligibleForManualKyc(user: UserDocument): void {
    const targetRole = (user.role ?? "").toLowerCase();
    const isStaffAccount =
      targetRole === (UserRole.ADMIN as string) ||
      targetRole === (UserRole.SUPERADMIN as string) ||
      targetRole === (UserRole.GESTOR as string) ||
      Boolean(user.subrol);
    if (isStaffAccount) {
      throw new ForbiddenException(
        "No está permitido verificar manualmente cuentas administrativas o de colaboradores.",
      );
    }

    // AUD-H08: Reject already-verified, inactive, deletion-requested, or incomplete accounts.
    if (user.identityVerified) {
      throw new BadRequestException(
        "La identidad de este usuario ya se encuentra verificada.",
      );
    }
    if (user.isActive === false || user.accountDeletionRequested === true) {
      throw new BadRequestException(
        "No se puede verificar una cuenta inactiva o con eliminación solicitada.",
      );
    }
    if (!user.emailVerified) {
      throw new BadRequestException(
        "El usuario debe verificar primero su correo electrónico antes de la verificación manual.",
      );
    }
  }

  private extractManualKycDetails(user: UserDocument): {
    primerNombre: string;
    primerApellido: string;
    fullName: string;
    docNumber: string;
    docType: string;
  } {
    const existingKyc = user.identityVerification;
    const personal = user.profile?.["datos-personales"] as
      Record<string, unknown> | undefined;
    const primerNombre = (personal?.primerNombre as string) || "";
    const primerApellido = (personal?.primerApellido as string) || "";
    const fullName =
      existingKyc?.fullName ||
      `${primerNombre} ${primerApellido}`.trim() ||
      "Verificado Manual";
    const rawDocType =
      existingKyc?.documentType || (personal?.tipoDocumento as string) || "CC";
    const docType =
      mapDocumentType(rawDocType) ?? normalizeRuntDocumentType(rawDocType);
    const rawDocNumber =
      existingKyc?.documentNumber ||
      (personal?.numeroDocumento as string) ||
      "";
    const docNumber = normalizeRuntDocumentNumber(docType, rawDocNumber);
    if (docNumber.length < 5) {
      throw new BadRequestException(
        "El usuario debe registrar primero un número de documento válido (mín. 5 caracteres) en Datos Personales antes de la verificación manual.",
      );
    }
    return { primerNombre, primerApellido, fullName, docNumber, docType };
  }

  private recomputeProfileSectionsForManualKyc(user: UserDocument): void {
    const profile = user.profile ?? {};
    let completedSections = [...(user.completedSections ?? [])];
    for (const section of REQUIRED_PROFILE_SECTIONS) {
      const secData = profile[section] ?? {};
      if (isSectionValid(section, secData, true)) {
        if (!completedSections.includes(section)) {
          completedSections.push(section);
        }
      } else {
        completedSections = completedSections.filter((s) => s !== section);
      }
    }
    user.completedSections = completedSections;
    user.profileCompleted = REQUIRED_PROFILE_SECTIONS.every((s) =>
      completedSections.includes(s),
    );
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

    this.assertEligibleForManualKyc(user);
    const { primerNombre, primerApellido, fullName, docNumber, docType } =
      this.extractManualKycDetails(user);

    const duplicateVerified = await this.userModel
      .findOne({
        _id: { $ne: user._id },
        identityVerified: true,
        "identityVerification.documentNumber": docNumber,
      })
      .lean();
    if (duplicateVerified) {
      throw new BadRequestException(
        "Este número de documento ya se encuentra verificado en otra cuenta.",
      );
    }

    const existingKyc = user.identityVerification;
    user.identityVerified = true;
    user.identityVerifiedAt = new Date();
    user.identityVerification = {
      documentType: docType,
      documentNumber: docNumber,
      fullName: fullName,
      firstName: existingKyc?.firstName ?? primerNombre ?? null,
      lastName: existingKyc?.lastName ?? primerApellido ?? null,
      dateOfBirth: existingKyc?.dateOfBirth ?? null,
      gender: existingKyc?.gender ?? null,
      documentStatus: existingKyc?.documentStatus ?? "VIGENTE",
      expirationDate: existingKyc?.expirationDate ?? null,
      verifikId: existingKyc?.verifikId ?? null,
      verifiedAt: new Date(),
      verifiedBy: req.user.userId,
      verificationMethod: "manual_gestion",
    };

    this.recomputeProfileSectionsForManualKyc(user);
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
