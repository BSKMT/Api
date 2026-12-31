import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from "@nestjs/common";
import {
  ArphaRequestDocument,
  ArphaRequestStatus,
} from "../../arpha/schemas/arpha-request.schema";
import { UserRole, UserSubrole } from "../../users/schemas/user.schema";
import { UpdateGestionStatusDto } from "../dto/gestion-arpha.dto";

export interface ArphaGestionActor {
  userId: string;
  role?: string;
  subrol?: string | null;
}

export interface ArphaAssigneeCandidate {
  _id?: unknown;
  email?: string;
  role?: string | null;
  subrol?: string | null;
  isActive?: boolean;
  contractorInfo?: { nombres?: string; apellidos?: string } | null;
  profile?: Record<string, unknown>;
}

export const ARPHA_ELIGIBLE_SUBROLES = new Set<string>([
  UserSubrole.LIDER_ARPHA,
  UserSubrole.GESTOR_CAMPO_ARPHA,
  UserSubrole.GESTOR_MESA_ARPHA,
]);

export const ALLOWED_ARPHA_TRANSITIONS: Record<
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

export function isArphaGestionLeaderOrAdmin(user: ArphaGestionActor): boolean {
  return (
    user.role === UserRole.ADMIN ||
    user.role === UserRole.SUPERADMIN ||
    user.subrol === UserSubrole.LIDER_ARPHA
  );
}

export function deriveStaffDisplayName(staff: {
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

export function buildArphaRequestsFilter(
  user: ArphaGestionActor,
): Record<string, unknown> {
  if (isArphaGestionLeaderOrAdmin(user)) {
    return {};
  }

  if (user.subrol === UserSubrole.GESTOR_CAMPO_ARPHA) {
    return {
      $or: [
        { assignedGestorId: user.userId },
        {
          status: ArphaRequestStatus.PENDING,
          assignedGestorId: null,
        },
      ],
    };
  }

  if (user.subrol === UserSubrole.GESTOR_MESA_ARPHA) {
    return {
      $or: [
        { assignedGestorId: user.userId },
        {
          assignedType: "mesa",
          status: ArphaRequestStatus.PENDING,
          assignedGestorId: null,
        },
      ],
    };
  }

  throw new ForbiddenException(
    "No tienes permisos para consultar solicitudes ARPHA",
  );
}

export function resolveEligibleArphaAssignee(
  assignee: ArphaAssigneeCandidate | null | undefined,
): { assigneeId: string; canonicalName: string } {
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
  return {
    assigneeId: String(assignee._id),
    canonicalName: deriveStaffDisplayName(assignee),
  };
}

export function validateArphaStatusTransition(
  request: ArphaRequestDocument,
  dto: UpdateGestionStatusDto,
  user: ArphaGestionActor,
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

  const isLeaderOrAdmin = isArphaGestionLeaderOrAdmin(user);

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

export function buildArphaStatusUpdateQuery(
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
