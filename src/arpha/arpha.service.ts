import {
  Injectable,
  Logger,
  NotFoundException,
  BadRequestException,
  ConflictException,
} from "@nestjs/common";
import { InjectModel } from "@nestjs/mongoose";
import { Model } from "mongoose";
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
} from "./arpha.constants";
import {
  ArphaCallerUser,
  buildArphaCancelPolicy,
  partitionArphaRequests,
  resolveArphaLocation,
  resolveDynamicArphaAmount,
  throwArphaCancelFailure,
  validateArphaPaymentPreconditions,
} from "./arpha.helpers";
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
    const { isMember, amount } = resolveDynamicArphaAmount(
      dto.requestType,
      membershipLevel,
      pricingConfig.perksAndRates?.arphaPricing,
    );
    const { location: finalLocation, coordinates: finalCoordinates } =
      await resolveArphaLocation(dto, this.mapboxService);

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
    callerUser?: ArphaCallerUser,
  ): Promise<{ message: string }> {
    const { isLeaderOrAdmin, allowedCancelStatuses, ownershipQuery } =
      buildArphaCancelPolicy(userId, requestId, callerUser);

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
      throwArphaCancelFailure(existing, isLeaderOrAdmin);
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
    return partitionArphaRequests(requests);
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
    const precondition = validateArphaPaymentPreconditions(
      existing,
      requestId,
      transactionReference,
      paidAmount,
      this.logger,
    );
    if (precondition === "already_linked" && existing) {
      return existing;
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
