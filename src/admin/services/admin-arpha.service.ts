import {
  Injectable,
  Logger,
  NotFoundException,
  BadRequestException,
} from "@nestjs/common";
import { InjectModel } from "@nestjs/mongoose";
import { Model } from "mongoose";
import {
  ArphaRequest,
  ArphaRequestDocument,
  ArphaRequestStatus,
} from "../../arpha/schemas/arpha-request.schema";
import { AssignArphaRequestDto } from "../dto/assign-arpha-request.dto";
import { UpdateArphaStatusDto } from "../dto/update-arpha-status.dto";
import { ensureString } from "../../common/utils/sanitize-query.util";
import { parsePositiveInt } from "../../common/utils/pagination.util";
import { sanitizeForLog } from "../../common/utils/log-redact.util";

const FINALIZED_ARPHA_STATUSES = [
  ArphaRequestStatus.COMPLETED,
  ArphaRequestStatus.CANCELLED,
];

function getStatusTransitionConflictMessage(
  status: ArphaRequestStatus,
): string {
  switch (status) {
    case ArphaRequestStatus.EN_CAMINO:
      return "No se puede reactivar una solicitud finalizada";
    case ArphaRequestStatus.EN_SITIO:
      return "No se puede cambiar el estado de una solicitud finalizada";
    case ArphaRequestStatus.COMPLETED:
      return "No se puede completar una solicitud cancelada";
    case ArphaRequestStatus.CANCELLED:
      return "No se puede cancelar una solicitud completada";
    default:
      return "Estado inválido";
  }
}

function buildStatusTransitionSpec(
  id: string,
  dto: UpdateArphaStatusDto,
  now: Date,
): {
  filter: Record<string, unknown>;
  update: Record<string, unknown>;
} {
  switch (dto.status) {
    case ArphaRequestStatus.PENDING:
      throw new BadRequestException(
        "No se puede revertir a PENDING desde administración",
      );
    case ArphaRequestStatus.EN_CAMINO:
      return {
        filter: { _id: id, status: { $nin: FINALIZED_ARPHA_STATUSES } },
        update: { $set: { status: ArphaRequestStatus.EN_CAMINO } },
      };
    case ArphaRequestStatus.EN_SITIO:
      return {
        filter: { _id: id, status: { $nin: FINALIZED_ARPHA_STATUSES } },
        update: { $set: { status: ArphaRequestStatus.EN_SITIO } },
      };
    case ArphaRequestStatus.COMPLETED:
      return {
        filter: { _id: id, status: { $ne: ArphaRequestStatus.CANCELLED } },
        update: {
          $set: {
            status: ArphaRequestStatus.COMPLETED,
            resolvedAt: now,
            ...(dto.resolution ? { resolution: dto.resolution } : {}),
          },
          $unset: { activeRequestKey: "" },
        },
      };
    case ArphaRequestStatus.CANCELLED:
      return {
        filter: { _id: id, status: { $ne: ArphaRequestStatus.COMPLETED } },
        update: {
          $set: {
            status: ArphaRequestStatus.CANCELLED,
            cancelledAt: now,
            ...(dto.resolution ? { resolution: dto.resolution } : {}),
          },
          $unset: { activeRequestKey: "" },
        },
      };
    default:
      throw new BadRequestException("Estado inválido");
  }
}

@Injectable()
export class AdminArphaService {
  private readonly logger = new Logger(AdminArphaService.name);

  constructor(
    @InjectModel(ArphaRequest.name)
    private readonly arphaRequestModel: Model<ArphaRequestDocument>,
  ) {}

  async listRequests(filters: {
    status?: string;
    requestType?: string;
    limit?: number;
    page?: number;
  }) {
    // M2: Sanitize filter
    const filter: Record<string, unknown> = {};
    const status = ensureString(filters.status);
    if (status) filter.status = status;
    const requestType = ensureString(filters.requestType);
    if (requestType) filter.requestType = requestType;

    const page = parsePositiveInt(filters.page, 1, 10000);
    const limit = parsePositiveInt(filters.limit, 25, 100);
    const skip = (page - 1) * limit;

    const [items, total] = await Promise.all([
      this.arphaRequestModel
        .find(filter)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      this.arphaRequestModel.countDocuments(filter),
    ]);

    return {
      items,
      total,
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    };
  }

  async getRequest(id: string): Promise<ArphaRequestDocument> {
    const request = await this.arphaRequestModel.findById(id);
    if (!request) {
      throw new NotFoundException("Solicitud no encontrada");
    }
    return request;
  }

  async assignRequest(
    id: string,
    dto: AssignArphaRequestDto,
    actorId = "",
  ): Promise<ArphaRequestDocument> {
    const setFields: Record<string, unknown> = {};
    if (dto.assignedTechnician !== undefined) {
      setFields.assignedTechnician = dto.assignedTechnician;
    }
    if (dto.eta !== undefined) {
      setFields.eta = dto.eta;
    }

    const saved = await this.arphaRequestModel.findOneAndUpdate(
      { _id: id, status: { $nin: FINALIZED_ARPHA_STATUSES } },
      { $set: setFields },
      { returnDocument: "after" },
    );
    if (!saved) {
      const exists = await this.arphaRequestModel.exists({ _id: id });
      if (!exists) {
        throw new NotFoundException("Solicitud no encontrada");
      }
      throw new BadRequestException(
        "No se puede asignar una solicitud completada o cancelada",
      );
    }

    this.logger.log(
      `ARPHA request assigned: id=${sanitizeForLog(id)} technician=${sanitizeForLog(dto.assignedTechnician ?? "n/a")} actor=${sanitizeForLog(actorId || "unknown")}`,
    );
    return saved;
  }

  async updateStatus(
    id: string,
    dto: UpdateArphaStatusDto,
    actorId = "",
  ): Promise<ArphaRequestDocument> {
    const now = new Date();
    const { filter, update } = buildStatusTransitionSpec(id, dto, now);

    let saved: ArphaRequestDocument | null = null;
    if (dto.status === ArphaRequestStatus.EN_SITIO) {
      saved = await this.arphaRequestModel.findOneAndUpdate(
        { ...filter, arrivedAt: null },
        { $set: { status: ArphaRequestStatus.EN_SITIO, arrivedAt: now } },
        { returnDocument: "after" },
      );
    }
    saved ??= await this.arphaRequestModel.findOneAndUpdate(filter, update, {
      returnDocument: "after",
    });

    if (!saved) {
      const exists = await this.arphaRequestModel.exists({ _id: id });
      if (!exists) {
        throw new NotFoundException("Solicitud no encontrada");
      }
      throw new BadRequestException(
        getStatusTransitionConflictMessage(dto.status),
      );
    }

    this.logger.log(
      `ARPHA request status updated: id=${sanitizeForLog(id)} status=${dto.status} actor=${sanitizeForLog(actorId || "unknown")}`,
    );
    return saved;
  }
}
