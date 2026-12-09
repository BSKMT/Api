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
import { UserRole, UserSubrole } from "../users/schemas/user.schema";
import {
  ArphaRequest,
  ArphaRequestDocument,
  ArphaRequestStatus,
  ARPHA_PRICING,
} from "./schemas/arpha-request.schema";
import { CreateArphaRequestDto } from "./dto/create-arpha-request.dto";
import { RateArphaRequestDto } from "./dto/rate-arpha-request.dto";
import {
  ArphaPricingResult,
  ACTIVE_ARPHA_STATUSES,
  calculateArphaPrice,
  isLegendMember,
} from "./arpha.constants";
import { MapboxService } from "../mapbox/mapbox.service";
import { SystemPricingConfigService } from "../admin/services/system-pricing-config.service";
import { maskReference, maskUserId } from "../common/utils/log-redact.util";

export type { ArphaPricingResult };

@Injectable()
export class ArphaService {
  private readonly logger = new Logger(ArphaService.name);

  constructor(
    @InjectModel(ArphaRequest.name)
    private readonly arphaRequestModel: Model<ArphaRequestDocument>,
    private readonly mapboxService: MapboxService,
    private readonly pricingConfigService: SystemPricingConfigService,
  ) {}

  async createRequest(
    userId: string,
    dto: CreateArphaRequestDto,
    membershipLevel: string | null = null,
  ): Promise<ArphaPricingResult> {
    const activeRequest = await this.arphaRequestModel.findOne({
      userId,
      status: { $in: ACTIVE_ARPHA_STATUSES },
    });
    if (activeRequest) {
      throw new BadRequestException(
        "Ya tienes una solicitud de asistencia activa",
      );
    }

    const pricingConfig = await this.pricingConfigService.getConfig();
    const isMember = isLegendMember(membershipLevel);
    const arphaRates = pricingConfig.perksAndRates?.arphaPricing;
    const dynamicPrice =
      arphaRates?.[dto.requestType as keyof typeof arphaRates] ??
      ARPHA_PRICING[dto.requestType] ??
      55000;
    const amount = isMember ? 0 : dynamicPrice;

    let finalLocation = dto.location;
    let finalCoordinates = dto.coordinates
      ? { lat: dto.coordinates.lat, lng: dto.coordinates.lng }
      : null;

    if (
      finalCoordinates &&
      (/^lat:\s*[0-9.-]+/i.test(dto.location) || dto.location.trim().length < 5)
    ) {
      const geo = await this.mapboxService.reverseGeocode(
        finalCoordinates.lat,
        finalCoordinates.lng,
      );
      if (geo?.full) {
        finalLocation = geo.full;
      }
    } else if (
      !finalCoordinates &&
      dto.location &&
      !/^lat:\s*[0-9.-]+/i.test(dto.location)
    ) {
      const geo = await this.mapboxService.forwardGeocode(dto.location);
      if (geo) {
        finalCoordinates = { lat: geo.lat, lng: geo.lng };
      }
    }

    const request = new this.arphaRequestModel({
      userId,
      requestType: dto.requestType,
      status: ArphaRequestStatus.PENDING,
      location: finalLocation,
      coordinates: finalCoordinates,
      description: dto.description ?? null,
      isMember,
      amount,
      paymentConfirmed: isMember,
      activeRequestKey: userId,
    });

    let saved: ArphaRequestDocument;
    try {
      saved = await request.save();
    } catch (err: unknown) {
      if ((err as { code?: number })?.code === 11000) {
        throw new ConflictException(
          "Ya tienes una solicitud de asistencia activa",
        );
      }
      throw err;
    }

    this.logger.log(
      `ARPHA request created: id=${String(saved._id)} user=${userId} type=${dto.requestType} amount=${amount}`,
    );
    return {
      request: saved,
      pricing: { amount, isMember, requiresPayment: !isMember && amount > 0 },
    };
  }

  async cancelRequest(
    userId: string,
    requestId: string,
    callerUser?: {
      userId: string;
      role?: string;
      subrol?: string | null;
      adminPermissions?: string[];
      authPortal?: string;
    },
  ): Promise<{ message: string }> {
    const hasStaffPortal =
      callerUser?.authPortal === "fascia" ||
      callerUser?.authPortal === "console" ||
      callerUser?.authPortal === "superadmin";
    const adminPerms = Array.isArray(callerUser?.adminPermissions)
      ? callerUser.adminPermissions
      : [];
    const isAuthorizedAdmin =
      callerUser?.role === UserRole.ADMIN &&
      (adminPerms.includes("*") ||
        adminPerms.includes("arpha") ||
        adminPerms.includes("events"));
    const isLeaderOrAdmin =
      hasStaffPortal &&
      (callerUser?.role === UserRole.SUPERADMIN ||
        isAuthorizedAdmin ||
        callerUser?.subrol === UserSubrole.LIDER_ARPHA);

    const allowedCancelStatuses = isLeaderOrAdmin
      ? {
          $nin: [ArphaRequestStatus.COMPLETED, ArphaRequestStatus.CANCELLED],
        }
      : {
          $in: [ArphaRequestStatus.PENDING, ArphaRequestStatus.EN_CAMINO],
        };

    const ownershipQuery = isLeaderOrAdmin
      ? { _id: requestId }
      : { _id: requestId, userId };

    // AUD-M01: Atomic conditional cancel prevents TOCTOU race against EN_SITIO/COMPLETED transitions.
    const cancelled = await this.arphaRequestModel.findOneAndUpdate(
      { ...ownershipQuery, status: allowedCancelStatuses },
      {
        $set: {
          status: ArphaRequestStatus.CANCELLED,
          cancelledAt: new Date(),
        },
        $unset: { activeRequestKey: 1 },
      },
      { returnDocument: "after" },
    );

    if (!cancelled) {
      const existing = await this.arphaRequestModel.findOne(ownershipQuery);
      if (!existing) throw new NotFoundException("Solicitud no encontrada");
      if (
        existing.status === ArphaRequestStatus.COMPLETED ||
        existing.status === ArphaRequestStatus.CANCELLED
      ) {
        throw new BadRequestException(
          "No se puede cancelar una solicitud completada o ya cancelada",
        );
      }
      if (existing.status === ArphaRequestStatus.EN_SITIO && !isLeaderOrAdmin) {
        throw new ForbiddenException(
          "La solicitud ya se encuentra marcada en sitio. Solo un líder operativo puede cancelar este auxilio.",
        );
      }
      throw new BadRequestException("No se pudo cancelar la solicitud");
    }

    this.logger.log(
      `ARPHA request cancelled: id=${requestId} by user=${maskUserId(userId)}`,
    );
    return { message: "Solicitud cancelada exitosamente" };
  }

  async rateRequest(
    userId: string,
    requestId: string,
    dto: RateArphaRequestDto,
  ): Promise<ArphaRequestDocument> {
    // AUD-M01: Atomic single-rating guard prevents concurrent duplicate rating writes.
    const rated = await this.arphaRequestModel.findOneAndUpdate(
      {
        _id: requestId,
        userId,
        status: ArphaRequestStatus.COMPLETED,
        rating: null,
      },
      {
        $set: {
          rating: dto.rating,
          comment: dto.comment ?? null,
        },
      },
      { returnDocument: "after" },
    );
    if (rated) return rated;

    const existing = await this.arphaRequestModel.findOne({
      _id: requestId,
      userId,
    });
    if (!existing) throw new NotFoundException("Solicitud no encontrada");
    if (existing.status !== ArphaRequestStatus.COMPLETED) {
      throw new BadRequestException(
        "Solo se pueden calificar solicitudes completadas",
      );
    }
    throw new BadRequestException("Ya has calificado esta solicitud");
  }

  async getMyRequests(userId: string): Promise<{
    active: ArphaRequestDocument[];
    history: ArphaRequestDocument[];
  }> {
    const requests = await this.arphaRequestModel
      .find({ userId })
      .sort({ createdAt: -1 })
      .limit(100)
      .lean();
    const active = requests.filter((r) =>
      (ACTIVE_ARPHA_STATUSES as readonly string[]).includes(r.status),
    );
    const history = requests.filter(
      (r) =>
        r.status === ArphaRequestStatus.COMPLETED ||
        r.status === ArphaRequestStatus.CANCELLED,
    );
    return { active, history };
  }

  async getActiveCount(userId: string): Promise<number> {
    return this.arphaRequestModel.countDocuments({
      userId,
      status: { $in: ACTIVE_ARPHA_STATUSES },
    });
  }

  async findPendingRequestForUser(
    requestId: string,
    userId: string,
  ): Promise<ArphaRequestDocument | null> {
    if (!requestId || !/^[a-f\d]{24}$/i.test(requestId)) return null;
    return this.arphaRequestModel.findOne({
      _id: requestId,
      userId,
      status: { $in: ACTIVE_ARPHA_STATUSES },
      paymentConfirmed: { $ne: true },
    });
  }

  async linkArphaPayment(
    userId: string,
    requestId: string,
    transactionReference: string,
    paidAmount?: number,
  ): Promise<ArphaRequestDocument> {
    const existing = await this.arphaRequestModel.findOne({
      _id: requestId,
      userId,
    });
    if (!existing) throw new NotFoundException("Solicitud no encontrada");
    if (existing.status === ArphaRequestStatus.CANCELLED) {
      throw new BadRequestException(
        "No se puede vincular un pago a una solicitud ARPHA cancelada",
      );
    }
    if (
      existing.paymentConfirmed &&
      existing.transactionReference === transactionReference
    ) {
      return existing;
    }
    if (
      typeof paidAmount === "number" &&
      existing.amount > 0 &&
      paidAmount < existing.amount
    ) {
      this.logger.error(
        `ARPHA payment amount mismatch: id=${requestId} expected=${existing.amount} paid=${paidAmount} ref=${maskReference(transactionReference)}`,
      );
      throw new BadRequestException(
        "El monto pagado no corresponde al valor de la solicitud ARPHA",
      );
    }

    // AUD-M01: Atomic conditional guard prevents linking payment twice or onto cancelled requests.
    const request = await this.arphaRequestModel.findOneAndUpdate(
      {
        _id: requestId,
        userId,
        status: { $ne: ArphaRequestStatus.CANCELLED },
        paymentConfirmed: { $ne: true },
      },
      { $set: { transactionReference, paymentConfirmed: true } },
      { returnDocument: "after" },
    );
    if (!request) {
      const latest = await this.arphaRequestModel.findOne({
        _id: requestId,
        userId,
      });
      if (
        latest?.paymentConfirmed &&
        latest.transactionReference === transactionReference
      ) {
        return latest;
      }
      throw new ConflictException(
        "La solicitud ARPHA ya fue pagada o cancelada",
      );
    }

    this.logger.log(
      `ARPHA payment linked: id=${requestId} ref=${maskReference(transactionReference)}`,
    );
    return request;
  }

  getPricingInfo(requestType: string, membershipLevel: string | null) {
    const { isMember, amount } = calculateArphaPrice(
      requestType,
      membershipLevel,
    );
    return {
      amount,
      isMember,
      requiresPayment: !isMember && amount > 0,
      servicePrices: ARPHA_PRICING,
    };
  }
}
