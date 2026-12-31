import {
  BadRequestException,
  HttpException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from "@nestjs/common";
import { InjectModel } from "@nestjs/mongoose";
import { Model, Types } from "mongoose";
import { UsersService } from "../users/users.service";
import {
  GarageMotorcycle,
  GarageMotorcycleDocument,
} from "../garage/schemas/garage-motorcycle.schema";
import {
  AuditSeverity,
  SecurityAuditService,
} from "../common/audit/security-audit.service";
import { SuraQuote, SuraQuoteDocument } from "./schemas/sura-quote.schema";
import {
  SuraQuoteQuota,
  SuraQuoteQuotaDocument,
} from "./schemas/sura-quote-quota.schema";
import {
  SuraConfigService,
  type SuraAuditContext,
} from "./sura-config.service";
import { SuraHttpClient } from "./sura-http.client";
import {
  normalizeSuraQuoteNodes,
  validateQuoteVehicleRules,
} from "./sura-mappers.helper";
import {
  buildSuraQuoteContact,
  extractVerifiedUserInsuranceIdentity,
} from "./sura-user-context.helper";
import {
  buildMemberPrefillResponse,
  buildSearchQuotationPayload,
  buildSuraQuoteDocumentInput,
  buildSuraQuotePayload,
  mapQuoteUpstreamFailureException,
} from "./sura-quote.helper";
import {
  claimDailyQuoteLease,
  releaseQuoteLease,
  resolveQuoteVehicleInput,
} from "./sura-quote-quota.helper";
import type { CreateSuraQuoteDto } from "./dto/create-sura-quote.dto";
import type { SearchSuraQuotationDto } from "./dto/sura-ops.dto";

const MAX_QUOTES_LIST_LIMIT = 50;

@Injectable()
export class SuraQuoteService {
  constructor(
    @InjectModel(SuraQuote.name)
    private readonly quoteModel: Model<SuraQuoteDocument>,
    @InjectModel(SuraQuoteQuota.name)
    private readonly quotaModel: Model<SuraQuoteQuotaDocument>,
    @InjectModel(GarageMotorcycle.name)
    private readonly motoModel: Model<GarageMotorcycleDocument>,
    private readonly usersService: UsersService,
    private readonly suraConfigService: SuraConfigService,
    private readonly suraHttpClient: SuraHttpClient,
    private readonly securityAudit: SecurityAuditService,
  ) {}

  async getMemberPrefill(userId: string): Promise<Record<string, unknown>> {
    const [user, motorcycles, publicStatus] = await Promise.all([
      this.usersService.findById(userId),
      this.motoModel
        .find({ userId })
        .sort({ isPrimary: -1, updatedAt: -1 })
        .limit(20)
        .lean(),
      this.suraConfigService.getPublicStatus(),
    ]);

    if (!user) {
      throw new NotFoundException("Usuario no encontrado.");
    }

    return buildMemberPrefillResponse(user, motorcycles, publicStatus);
  }

  private async handleQuoteUpstreamFailure(params: {
    userId: string;
    modality: string;
    upstream: {
      kind: string;
      status: number;
      requestId: string | null;
      message: string;
    };
    auditCtx: SuraAuditContext;
  }): Promise<HttpException> {
    const { userId, modality, upstream, auditCtx } = params;
    await this.securityAudit.recordEvent({
      requestId: auditCtx.requestId,
      eventType: "SURA_QUOTE_FAILED",
      severity:
        upstream.kind === "unauthorized"
          ? AuditSeverity.ERROR
          : AuditSeverity.WARN,
      clientIp: auditCtx.clientIp,
      method: auditCtx.method,
      path: auditCtx.path,
      statusCode: upstream.status,
      userId,
      userAgent: auditCtx.userAgent,
      details: {
        modality,
        kind: upstream.kind,
        suraRequestId: upstream.requestId,
      },
    });

    return mapQuoteUpstreamFailureException(upstream);
  }

  async createQuote(
    userId: string,
    dto: CreateSuraQuoteDto,
    auditCtx: SuraAuditContext,
  ): Promise<Record<string, unknown>> {
    const { config, modality, producer, policyNumber } =
      await this.suraConfigService.assertOperationalForModality(dto.modality);

    const user = await this.usersService.findById(userId);
    if (!user) {
      throw new NotFoundException("Usuario no encontrado.");
    }

    const identity = extractVerifiedUserInsuranceIdentity(user);
    const vehicleInput = await resolveQuoteVehicleInput(
      this.motoModel,
      userId,
      dto,
    );
    validateQuoteVehicleRules({
      plate: vehicleInput.plate,
      fasecoldaCode: vehicleInput.fasecoldaCode,
      modelYear: vehicleInput.modelYear,
      isZeroKm: dto.isZeroKm,
      isArmored: dto.isArmored,
      hasThermoKing: dto.hasThermoKing,
      hasVehicularGas: dto.hasVehicularGas,
      specialAccessoriesValue: dto.specialAccessoriesValue,
    });

    const dayKey = await claimDailyQuoteLease(
      this.quotaModel,
      userId,
      config.maxQuotesPerUserPerDay,
    );

    try {
      const suraContact = buildSuraQuoteContact(identity);
      const suraPayload = buildSuraQuotePayload({
        dto,
        vehicleInput,
        suraContact,
        producer,
        policyNumber,
      });

      const upstream = await this.suraHttpClient.requestQuote(
        modality,
        suraPayload,
      );

      if (!upstream.ok) {
        throw await this.handleQuoteUpstreamFailure({
          userId,
          modality,
          upstream,
          auditCtx,
        });
      }

      const rawNodes = Array.isArray(upstream.data) ? upstream.data : [];
      const plans = normalizeSuraQuoteNodes(rawNodes);
      const successCount = plans.filter((p) => p.isSuccess).length;

      const created = await this.quoteModel.create(
        buildSuraQuoteDocumentInput({
          userId,
          dto,
          vehicleInput,
          modality,
          environment: config.environment,
          quoteValidityDays: config.quoteValidityDays,
          suraContact,
          plans,
          upstreamRequestId: upstream.requestId,
        }),
      );

      await this.securityAudit.recordEvent({
        requestId: auditCtx.requestId,
        eventType: "SURA_QUOTE_CREATED",
        severity: AuditSeverity.INFO,
        clientIp: auditCtx.clientIp,
        method: auditCtx.method,
        path: auditCtx.path,
        statusCode: 201,
        userId,
        userAgent: auditCtx.userAgent,
        details: {
          quoteId: String(created._id),
          modality,
          environment: config.environment,
          plansReturned: plans.length,
          successfulPlans: successCount,
        },
      });

      return created.toJSON() as unknown as Record<string, unknown>;
    } finally {
      await releaseQuoteLease(this.quotaModel, userId, dayKey);
    }
  }

  async listMemberQuotes(
    userId: string,
    limit = 20,
  ): Promise<Record<string, unknown>[]> {
    const safeLimit = Math.min(Math.max(1, limit), MAX_QUOTES_LIST_LIMIT);
    const quotes = await this.quoteModel
      .find({ userId })
      .sort({ createdAt: -1 })
      .limit(safeLimit);
    return quotes.map((q) => q.toJSON() as unknown as Record<string, unknown>);
  }

  async getMemberQuoteById(
    userId: string,
    quoteId: string,
  ): Promise<Record<string, unknown>> {
    if (!Types.ObjectId.isValid(quoteId)) {
      throw new BadRequestException("Identificador de cotización inválido.");
    }
    const quote = await this.quoteModel.findOne({ _id: quoteId, userId });
    if (!quote) {
      throw new NotFoundException("Cotización SURA no encontrada.");
    }
    return quote.toJSON() as unknown as Record<string, unknown>;
  }

  async searchUpstreamQuotation(
    dto: SearchSuraQuotationDto,
    actorId: string,
    auditCtx: SuraAuditContext,
  ): Promise<{
    plans: ReturnType<typeof normalizeSuraQuoteNodes>;
    requestId: string | null;
  }> {
    const { producer } =
      await this.suraConfigService.assertOperationalForModality();

    const payload = buildSearchQuotationPayload(dto, producer);

    const upstream = await this.suraHttpClient.searchQuotation(payload);
    if (!upstream.ok) {
      if (upstream.kind === "business_error" || upstream.kind === "not_found") {
        throw new NotFoundException(upstream.message);
      }
      throw new ServiceUnavailableException(upstream.message);
    }

    await this.securityAudit.recordEvent({
      requestId: auditCtx.requestId,
      eventType: "SURA_QUOTATION_SEARCHED",
      severity: AuditSeverity.INFO,
      clientIp: auditCtx.clientIp,
      method: auditCtx.method,
      path: auditCtx.path,
      statusCode: 200,
      userId: actorId,
      userAgent: auditCtx.userAgent,
      details: {
        criteriaKeys: Object.keys(payload),
        suraRequestId: upstream.requestId,
      },
    });

    const nodes = Array.isArray(upstream.data) ? upstream.data : [];
    return {
      plans: normalizeSuraQuoteNodes(nodes),
      requestId: upstream.requestId,
    };
  }
}
