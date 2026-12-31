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
import { UserSubrole } from "../../users/schemas/user.schema";
import { MapboxService } from "../../mapbox/mapbox.service";
import { maskUserId, sanitizeForLog } from "../../common/utils/log-redact.util";
import {
  AssignArphaDto,
  UpdateGestorLocationDto,
  UpdateGestionStatusDto,
} from "../dto/gestion-arpha.dto";
import {
  buildArphaRequestsFilter,
  buildArphaStatusUpdateQuery,
  isArphaGestionLeaderOrAdmin,
  resolveEligibleArphaAssignee,
  validateArphaStatusTransition,
  type ArphaGestionActor,
} from "./gestion-arpha.helpers";

export { AssignArphaDto, UpdateGestorLocationDto, UpdateGestionStatusDto };

@Injectable()
export class GestionArphaService {
  private readonly logger = new Logger(GestionArphaService.name);

  constructor(
    @InjectModel(ArphaRequest.name)
    private readonly arphaRequestModel: Model<ArphaRequestDocument>,
    private readonly usersService: UsersService,
    private readonly mapboxService: MapboxService,
  ) {}

  async listRequests(user: ArphaGestionActor) {
    const filter = buildArphaRequestsFilter(user);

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
    assignedBy: ArphaGestionActor,
  ) {
    // AUD-M01: Verify dto.gestorId exists as an active ARPHA staff member and derive name from DB.
    const assignee = await this.usersService.findById(
      dto.gestorId,
      "email role subrol isActive contractorInfo.nombres contractorInfo.apellidos profile.datos-personales.primerNombre profile.datos-personales.primerApellido",
    );
    const { assigneeId, canonicalName } =
      resolveEligibleArphaAssignee(assignee);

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

    // Preserve EN_SITIO if already on site; only advance PENDING -> EN_CAMINO.
    const nextStatus =
      request.status === ArphaRequestStatus.EN_SITIO
        ? ArphaRequestStatus.EN_SITIO
        : ArphaRequestStatus.EN_CAMINO;

    const updateSet: Record<string, unknown> = {
      assignedGestorId: assigneeId,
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
    user: ArphaGestionActor,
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

    if (
      !isArphaGestionLeaderOrAdmin(user) &&
      request.assignedGestorId !== user.userId
    ) {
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

  async updateStatus(
    requestId: string,
    dto: UpdateGestionStatusDto,
    user: ArphaGestionActor,
  ) {
    const request = await this.arphaRequestModel.findById(requestId);
    if (!request) {
      throw new NotFoundException("Solicitud ARPHA no encontrada");
    }

    const { isLeaderOrAdmin, isFieldGestorClaiming } =
      validateArphaStatusTransition(request, dto, user);
    const { filter, updateDoc } = buildArphaStatusUpdateQuery(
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
