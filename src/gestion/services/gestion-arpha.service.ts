import {
  Injectable,
  Logger,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
  ConflictException,
} from "@nestjs/common";
import { InjectModel } from "@nestjs/mongoose";
import { Model } from "mongoose";
import {
  ArphaRequest,
  ArphaRequestDocument,
  ArphaRequestStatus,
} from "../../arpha/schemas/arpha-request.schema";
import { UsersService } from "../../users/users.service";
import { UserRole, UserSubrole } from "../../users/schemas/user.schema";
import { MapboxService } from "../../mapbox/mapbox.service";
import { maskUserId, sanitizeForLog } from "../../common/utils/log-redact.util";
import {
  AssignArphaDto,
  UpdateGestorLocationDto,
  UpdateGestionStatusDto,
} from "../dto/gestion-arpha.dto";

export { AssignArphaDto, UpdateGestorLocationDto, UpdateGestionStatusDto };

const ARPHA_ELIGIBLE_SUBROLES = new Set<string>([
  UserSubrole.LIDER_ARPHA,
  UserSubrole.GESTOR_CAMPO_ARPHA,
  UserSubrole.GESTOR_MESA_ARPHA,
]);

const ALLOWED_ARPHA_TRANSITIONS: Record<
  ArphaRequestStatus,
  readonly ArphaRequestStatus[]
> = {
  [ArphaRequestStatus.PENDING]: [
    ArphaRequestStatus.EN_CAMINO,
    ArphaRequestStatus.CANCELLED,
  ],
  [ArphaRequestStatus.EN_CAMINO]: [
    ArphaRequestStatus.EN_SITIO,
    ArphaRequestStatus.COMPLETED,
    ArphaRequestStatus.CANCELLED,
  ],
  [ArphaRequestStatus.EN_SITIO]: [
    ArphaRequestStatus.COMPLETED,
    ArphaRequestStatus.CANCELLED,
  ],
  [ArphaRequestStatus.COMPLETED]: [],
  [ArphaRequestStatus.CANCELLED]: [],
};

function deriveStaffDisplayName(staff: {
  email?: string;
  contractorInfo?: { nombres?: string; apellidos?: string } | null;
  profile?: Record<string, unknown>;
}): string {
  const cName =
    `${staff.contractorInfo?.nombres ?? ""} ${staff.contractorInfo?.apellidos ?? ""}`.trim();
  if (cName) return cName;
  const personal = staff.profile?.["datos-personales"] as
    { primerNombre?: string; primerApellido?: string } | undefined;
  const pName =
    `${personal?.primerNombre ?? ""} ${personal?.primerApellido ?? ""}`.trim();
  return pName || staff.email || "Gestor ARPHA";
}

@Injectable()
export class GestionArphaService {
  private readonly logger = new Logger(GestionArphaService.name);

  constructor(
    @InjectModel(ArphaRequest.name)
    private readonly arphaRequestModel: Model<ArphaRequestDocument>,
    private readonly usersService: UsersService,
    private readonly mapboxService: MapboxService,
  ) {}

  async listRequests(user: {
    userId: string;
    role?: string;
    subrol?: string | null;
  }) {
    const isLeaderOrAdmin =
      user.role === UserRole.ADMIN ||
      user.role === UserRole.SUPERADMIN ||
      user.subrol === UserSubrole.LIDER_ARPHA;

    let filter: Record<string, unknown> = {};

    if (!isLeaderOrAdmin) {
      if (user.subrol === UserSubrole.GESTOR_CAMPO_ARPHA) {
        filter = {
          $or: [
            { assignedGestorId: user.userId },
            {
              status: ArphaRequestStatus.PENDING,
              assignedGestorId: null,
            },
          ],
        };
      } else if (user.subrol === UserSubrole.GESTOR_MESA_ARPHA) {
        filter = {
          $or: [
            { assignedGestorId: user.userId },
            {
              assignedType: "mesa",
              status: ArphaRequestStatus.PENDING,
              assignedGestorId: null,
            },
          ],
        };
      } else {
        throw new ForbiddenException(
          "No tienes permisos para consultar solicitudes ARPHA",
        );
      }
    }

    const items = await this.arphaRequestModel
      .find(filter)
      .sort({ createdAt: -1 })
      .limit(100)
      .lean();

    return {
      requests: items,
      total: items.length,
      userRole: user.role,
      userSubrol: user.subrol,
    };
  }

  async assignRequest(
    requestId: string,
    dto: AssignArphaDto,
    assignedBy: { userId: string; role?: string; subrol?: string | null },
  ) {
    // AUD-M01: Verify dto.gestorId exists as an active ARPHA staff member and derive name from DB.
    const assignee = await this.usersService.findById(
      dto.gestorId,
      "email role subrol isActive contractorInfo.nombres contractorInfo.apellidos profile.datos-personales.primerNombre profile.datos-personales.primerApellido",
    );
    if (!assignee || assignee.isActive === false) {
      throw new NotFoundException(
        "El gestor ARPHA seleccionado no existe o está inactivo",
      );
    }
    const assigneeRole = String(assignee.role ?? "");
    const isEligibleStaff =
      assigneeRole === String(UserRole.ADMIN) ||
      assigneeRole === String(UserRole.SUPERADMIN) ||
      (typeof assignee.subrol === "string" &&
        ARPHA_ELIGIBLE_SUBROLES.has(assignee.subrol));
    if (!isEligibleStaff) {
      throw new BadRequestException(
        "El usuario seleccionado no pertenece al equipo operativo de ARPHA",
      );
    }

    const request = await this.arphaRequestModel.findById(requestId);
    if (!request) {
      throw new NotFoundException("Solicitud ARPHA no encontrada");
    }

    if (
      request.status === ArphaRequestStatus.COMPLETED ||
      request.status === ArphaRequestStatus.CANCELLED
    ) {
      throw new BadRequestException(
        "No se puede asignar una solicitud completada o cancelada",
      );
    }

    const canonicalName = deriveStaffDisplayName(assignee);
    // Preserve EN_SITIO if already on site; only advance PENDING -> EN_CAMINO.
    const nextStatus =
      request.status === ArphaRequestStatus.EN_SITIO
        ? ArphaRequestStatus.EN_SITIO
        : ArphaRequestStatus.EN_CAMINO;

    const updateSet: Record<string, unknown> = {
      assignedGestorId: String(assignee._id),
      assignedGestorName: canonicalName,
      assignedTechnician: canonicalName,
      assignedType: dto.assignedType,
      status: nextStatus,
    };
    if (dto.eta) updateSet.eta = dto.eta.trim();

    const saved = await this.arphaRequestModel.findOneAndUpdate(
      {
        _id: requestId,
        status: {
          $nin: [ArphaRequestStatus.COMPLETED, ArphaRequestStatus.CANCELLED],
        },
      },
      { $set: updateSet },
      { returnDocument: "after" },
    );
    if (!saved) {
      throw new ConflictException(
        "La solicitud ARPHA ya fue completada o cancelada",
      );
    }

    this.logger.log(
      `ARPHA assigned: req=${requestId} gestor=${sanitizeForLog(canonicalName)} (${dto.assignedType}) by=${maskUserId(assignedBy.userId)}`,
    );

    return saved;
  }

  async updateGestorLocation(
    requestId: string,
    coords: UpdateGestorLocationDto,
    user: { userId: string; role?: string; subrol?: string | null },
  ) {
    const request = await this.arphaRequestModel.findById(requestId);
    if (!request) {
      throw new NotFoundException("Solicitud ARPHA no encontrada");
    }

    // AUD-M01: Block GPS location updates on already-closed requests.
    if (
      request.status === ArphaRequestStatus.COMPLETED ||
      request.status === ArphaRequestStatus.CANCELLED
    ) {
      throw new BadRequestException(
        "No se puede actualizar la ubicación en una solicitud completada o cancelada",
      );
    }

    const isLeaderOrAdmin =
      user.role === UserRole.ADMIN ||
      user.role === UserRole.SUPERADMIN ||
      user.subrol === UserSubrole.LIDER_ARPHA;

    if (!isLeaderOrAdmin && request.assignedGestorId !== user.userId) {
      throw new ForbiddenException(
        "No estás asignado como gestor de esta solicitud",
      );
    }

    const previousUpdatedAt = request.gestorLocation?.updatedAt
      ? new Date(request.gestorLocation.updatedAt).getTime()
      : 0;
    const nowMs = Date.now();

    request.gestorLocation = {
      lat: coords.lat,
      lng: coords.lng,
      updatedAt: new Date(nowMs),
    };

    const hasValidIncidentCoords =
      typeof request.coordinates?.lat === "number" &&
      typeof request.coordinates?.lng === "number" &&
      Number.isFinite(request.coordinates.lat) &&
      Number.isFinite(request.coordinates.lng);

    const shouldRecomputeEta =
      !request.eta || !previousUpdatedAt || nowMs - previousUpdatedAt >= 30_000;

    if (hasValidIncidentCoords && shouldRecomputeEta && request.coordinates) {
      const origin: [number, number] = [coords.lng, coords.lat];
      const dest: [number, number] = [
        request.coordinates.lng,
        request.coordinates.lat,
      ];
      const route = await this.mapboxService.getRouteDirections(origin, dest);
      if (route) {
        request.eta = `${route.durationMin}`;
      }
    }

    const saved = await request.save();
    return {
      success: true,
      requestId,
      gestorLocation: saved.gestorLocation,
      eta: saved.eta,
    };
  }

  private validateStatusTransitionPermissions(
    request: ArphaRequestDocument,
    dto: UpdateGestionStatusDto,
    user: { userId: string; role?: string; subrol?: string | null },
  ): { isLeaderOrAdmin: boolean; isFieldGestorClaiming: boolean } {
    if (
      request.status === ArphaRequestStatus.COMPLETED ||
      request.status === ArphaRequestStatus.CANCELLED
    ) {
      throw new BadRequestException(
        "La solicitud ya se encuentra finalizada o cancelada",
      );
    }

    if (
      dto.status === ArphaRequestStatus.EN_SITIO &&
      request.status === ArphaRequestStatus.EN_SITIO
    ) {
      throw new BadRequestException(
        "La solicitud ya se encuentra marcada en sitio",
      );
    }

    const isLeaderOrAdmin =
      user.role === UserRole.ADMIN ||
      user.role === UserRole.SUPERADMIN ||
      user.subrol === UserSubrole.LIDER_ARPHA;

    const isAssignedGestor =
      request.assignedGestorId != null &&
      String(request.assignedGestorId) === String(user.userId);

    // M-03: Field gestores can only self-claim UNASSIGNED PENDING requests (prevents hijacking).
    const isFieldGestorClaiming =
      user.subrol === UserSubrole.GESTOR_CAMPO_ARPHA &&
      !request.assignedGestorId &&
      request.status === ArphaRequestStatus.PENDING;

    if (!isLeaderOrAdmin && !isAssignedGestor && !isFieldGestorClaiming) {
      throw new ForbiddenException(
        "No tienes autorización para modificar esta solicitud",
      );
    }

    // AUD-M01: Enforce explicit ARPHA state transition map and restrict EN_SITIO -> CANCELLED to leaders/admins.
    const allowedNext = ALLOWED_ARPHA_TRANSITIONS[request.status] ?? [];
    if (!allowedNext.includes(dto.status)) {
      throw new BadRequestException(
        `Transición de estado ARPHA no permitida: ${request.status} -> ${dto.status}`,
      );
    }
    if (
      request.status === ArphaRequestStatus.EN_SITIO &&
      dto.status === ArphaRequestStatus.CANCELLED &&
      !isLeaderOrAdmin
    ) {
      throw new ForbiddenException(
        "Solo un líder operativo o administrador puede cancelar un auxilio marcado en sitio.",
      );
    }

    return { isLeaderOrAdmin, isFieldGestorClaiming };
  }

  private buildStatusUpdateQuery(
    requestId: string,
    request: ArphaRequestDocument,
    dto: UpdateGestionStatusDto,
    actor: {
      userId: string;
      isLeaderOrAdmin: boolean;
      isFieldGestorClaiming: boolean;
    },
  ): { filter: Record<string, unknown>; updateDoc: Record<string, unknown> } {
    const filter: Record<string, unknown> = {
      _id: requestId,
      status: request.status,
    };
    const updateSet: Record<string, unknown> = {
      status: dto.status,
    };
    const updateUnset: Record<string, 1> = {};

    if (actor.isFieldGestorClaiming) {
      // Atomic self-claim prevents two field gestores from claiming the same PENDING request simultaneously.
      filter.assignedGestorId = null;
      updateSet.assignedGestorId = actor.userId;
      updateSet.assignedType = "campo";
    } else if (!actor.isLeaderOrAdmin) {
      filter.assignedGestorId = actor.userId;
    }

    if (dto.resolution) {
      updateSet.resolution = dto.resolution.trim();
    }

    if (dto.status === ArphaRequestStatus.EN_SITIO) {
      if (!request.arrivedAt) updateSet.arrivedAt = new Date();
    } else if (dto.status === ArphaRequestStatus.COMPLETED) {
      updateSet.resolvedAt = new Date();
      updateUnset.activeRequestKey = 1;
    } else if (dto.status === ArphaRequestStatus.CANCELLED) {
      updateSet.cancelledAt = new Date();
      updateUnset.activeRequestKey = 1;
    }

    const updateDoc: Record<string, unknown> = { $set: updateSet };
    if (Object.keys(updateUnset).length > 0) {
      updateDoc.$unset = updateUnset;
    }

    return { filter, updateDoc };
  }

  async updateStatus(
    requestId: string,
    dto: UpdateGestionStatusDto,
    user: { userId: string; role?: string; subrol?: string | null },
  ) {
    const request = await this.arphaRequestModel.findById(requestId);
    if (!request) {
      throw new NotFoundException("Solicitud ARPHA no encontrada");
    }

    const { isLeaderOrAdmin, isFieldGestorClaiming } =
      this.validateStatusTransitionPermissions(request, dto, user);
    const { filter, updateDoc } = this.buildStatusUpdateQuery(
      requestId,
      request,
      dto,
      { userId: user.userId, isLeaderOrAdmin, isFieldGestorClaiming },
    );

    const updated = await this.arphaRequestModel.findOneAndUpdate(
      filter,
      updateDoc,
      { returnDocument: "after" },
    );
    if (!updated) {
      throw new ConflictException(
        "La solicitud ARPHA fue modificada o tomada por otro gestor simultáneamente.",
      );
    }

    return updated;
  }

  async listAvailableGestores() {
    return this.usersService.findStaffBySubroles([
      UserSubrole.LIDER_ARPHA,
      UserSubrole.GESTOR_CAMPO_ARPHA,
      UserSubrole.GESTOR_MESA_ARPHA,
    ]);
  }
}
