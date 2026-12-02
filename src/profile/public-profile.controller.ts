import {
  Controller,
  Get,
  Param,
  NotFoundException,
  Req,
  Post,
  Body,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Optional,
  UseGuards,
} from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import type { Request } from "express";
import { UsersService } from "../users/users.service";
import { SessionGuard } from "../auth/session.guard";
import {
  SecurityAuditService,
  AuditSeverity,
} from "../common/audit/security-audit.service";
import { SendFriendRequestDto } from "./public-profile.dto";
import { deriveDisplayName, privacyFlag, str } from "./public-profile.helpers";
import { isSerializedProfileToken } from "./profile-token.helper";
import {
  AuthenticatedRequestUser,
  canBypassSerializedToken,
  validateRequesterAccess,
  validateAntiIdorAccess,
  findUserByIdentifierHelper,
  buildPublicProfileResponse,
} from "./public-profile-access.helpers";
import type { OperationalSection } from "./public-profile-privileged.helpers";

export { SendFriendRequestDto };

const SENSITIVE_OPERATIONAL_SCOPES = new Set<string>([
  "superadmin",
  "gestor_arpha",
  "gestor_eventos",
  "gestor_cursos",
]);

function hasSensitiveOperationalData(
  op: OperationalSection | undefined,
): boolean {
  if (!op) return false;
  if (SENSITIVE_OPERATIONAL_SCOPES.has(op.scope)) return true;
  return Boolean(
    op.scope === "admin" &&
    op.data &&
    Object.prototype.hasOwnProperty.call(op.data, "saludArphaBasica"),
  );
}

@Controller("profile")
export class PublicProfileController {
  constructor(
    private readonly usersService: UsersService,
    @Optional() private readonly securityAudit?: SecurityAuditService,
  ) {}

  @Get("public/:identifier")
  @UseGuards(SessionGuard)
  @Throttle({ default: { ttl: 10000, limit: 20 } })
  async getPublicProfile(
    @Param("identifier") identifier: string,
    @Req() req: Request & { user?: AuthenticatedRequestUser },
  ) {
    const requester = req.user;
    const { isStaff, requesterMemberNumber } = await validateRequesterAccess(
      requester,
      this.usersService,
    );

    const isSerialized = isSerializedProfileToken(identifier);
    const canBypass = canBypassSerializedToken(requester!);

    // MED-02: Prevent 404-vs-403 enumeration oracle by blocking unserialized non-owner
    // lookups BEFORE querying MongoDB for another user.
    if (!isSerialized && !canBypass) {
      const normalizedId = identifier.trim();
      const upperId = normalizedId.toUpperCase();
      let ownMemberNumber = requesterMemberNumber;
      if (ownMemberNumber === null && upperId.startsWith("BSK-")) {
        const selfDoc = await this.usersService.findById(
          requester!.userId,
          "profile.membresia-ecosistema.numeroMiembro",
        );
        const memb = selfDoc?.profile?.["membresia-ecosistema"];
        ownMemberNumber = str(memb, "numeroMiembro") || null;
      }
      const matchesOwnId =
        normalizedId === requester!.userId ||
        (Boolean(ownMemberNumber) &&
          upperId === ownMemberNumber!.toUpperCase());
      if (!matchesOwnId) {
        throw new ForbiddenException(
          "Acceso restringido: Para proteger la privacidad y prevenir ataques de enumeración de miembros, debes usar el enlace seguro serializado o escanear el carnet oficial con la cámara.",
        );
      }
    }

    const user = await findUserByIdentifierHelper(
      identifier,
      this.usersService,
    );
    if (!user) {
      throw new NotFoundException("Perfil no encontrado o token inválido");
    }

    const isOwner =
      String(user._id) === requester!.userId ||
      user.betterAuthId === requester!.betterAuthId;

    validateAntiIdorAccess(
      isSerialized,
      requester!,
      isStaff,
      isOwner,
      user.profileCompleted ?? false,
    );

    const response = buildPublicProfileResponse(
      user,
      requester!,
      isOwner,
      isSerialized,
    );

    // MED-03: Audit access whenever decrypted health/legal operational data is returned.
    const operationalData = response.operationalData as
      OperationalSection | undefined;
    if (!isOwner && hasSensitiveOperationalData(operationalData)) {
      void this.securityAudit?.recordEvent({
        requestId:
          (req.headers?.["x-request-id"] as string | undefined) ||
          "profile-operational-access",
        eventType: "SENSITIVE_PROFILE_OPERATIONAL_ACCESS",
        severity: AuditSeverity.INFO,
        clientIp: req.ip || "unknown",
        method: req.method || "GET",
        path: "/api/profile/public/:identifier",
        statusCode: 200,
        userId: requester!.userId,
        userAgent: req.headers?.["user-agent"] ?? null,
        details: {
          action: "sensitive_profile_operational_access",
          targetUserId: String(user._id),
          scope: operationalData?.scope,
          authPortal: requester!.authPortal ?? null,
          viaQrToken: isSerialized,
        },
      });
    }

    return response;
  }

  @Post("friend-request")
  @UseGuards(SessionGuard)
  @Throttle({ default: { ttl: 60000, limit: 5 } })
  async sendFriendRequest(
    @Req() req: Request & { user: { userId: string } },
    @Body() body: SendFriendRequestDto,
  ) {
    const { targetMemberNumber, message } = body;

    if (!targetMemberNumber || typeof targetMemberNumber !== "string") {
      throw new BadRequestException("targetMemberNumber es requerido");
    }

    if (message && message.length > 500) {
      throw new BadRequestException(
        "El mensaje no puede exceder 500 caracteres",
      );
    }

    const target = await this.usersService.findByMemberNumber(
      targetMemberNumber.toUpperCase(),
    );
    if (!target) {
      throw new NotFoundException("Usuario no encontrado");
    }

    if (String(target._id) === req.user.userId) {
      throw new BadRequestException(
        "No puedes enviarte una solicitud a ti mismo",
      );
    }

    const allowFriendRequests = privacyFlag(
      target as unknown as Record<string, unknown>,
      "allowFriendRequests",
      false,
    );

    if (!allowFriendRequests) {
      throw new ForbiddenException(
        "Este miembro no acepta solicitudes de amistad",
      );
    }

    const existingRequests = target.friendRequests ?? [];
    const pendingRequests = existingRequests.filter(
      (r) => r.status === "pending",
    );
    if (pendingRequests.length >= 30) {
      throw new BadRequestException(
        "Este miembro ha alcanzado el límite de solicitudes pendientes.",
      );
    }

    const alreadyRequested = pendingRequests.some(
      (r) => r.fromUserId === req.user.userId,
    );
    if (alreadyRequested) {
      throw new BadRequestException(
        "Ya tienes una solicitud pendiente con este miembro",
      );
    }

    const sender = await this.usersService.findById(req.user.userId);
    if (!sender) {
      throw new NotFoundException("Remitente no encontrado");
    }

    const senderDisplayName = deriveDisplayName(
      sender.profile ?? {},
      sender.email,
    );
    const senderMemb = sender.profile?.["membresia-ecosistema"] ?? {};
    const senderMemberNumber = str(senderMemb, "numeroMiembro");

    const cleanMessage = message ? message.trim().slice(0, 500) : null;

    const newRequest = {
      fromUserId: req.user.userId,
      fromMemberNumber: senderMemberNumber,
      fromDisplayName: senderDisplayName,
      message: cleanMessage,
      status: "pending" as const,
      createdAt: new Date(),
    };

    const added = await this.usersService.addFriendRequest(
      String(target._id),
      newRequest,
    );
    if (!added) {
      throw new ConflictException(
        "Ya tienes una solicitud pendiente o este miembro alcanzó el límite de solicitudes.",
      );
    }

    return { message: "Solicitud de amistad enviada" };
  }
}
