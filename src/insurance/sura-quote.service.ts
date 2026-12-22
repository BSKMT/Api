import {
  BadRequestException,
  HttpException,
  HttpStatus,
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
import { encryptSensitiveField } from "../common/crypto/field-encryption.helper";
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
import { findDaneCityByCode } from "./sura-dane-catalog";
import {
  formatSuraLocalDateTime,
  mapDocumentTypeToSura,
  normalizeSuraQuoteNodes,
  validateQuoteVehicleRules,
} from "./sura-mappers.helper";
import {
  buildSuraQuoteContact,
  extractVerifiedUserInsuranceIdentity,
} from "./sura-user-context.helper";
import type { CreateSuraQuoteDto } from "./dto/create-sura-quote.dto";
import type { SearchSuraQuotationDto } from "./dto/sura-ops.dto";
import type {
  SuraQuotePolicyPayload,
  SuraQuoteRequestPayload,
  SuraSearchQuotationPayload,
} from "./sura.types";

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

    let insuredPrefill: Record<string, unknown> | null = null;
    let prefillWarning: string | null = null;
    try {
      const identity = extractVerifiedUserInsuranceIdentity(user);
      insuredPrefill = {
        bskDocumentType: identity.bskDocumentType,
        suraDocumentType: identity.suraDocumentType,
        documentNumber: identity.documentNumber,
        primerNombre: identity.primerNombre,
        segundoNombre: identity.segundoNombre ?? null,
        primerApellido: identity.primerApellido,
        segundoApellido: identity.segundoApellido ?? null,
        fechaNacimiento: identity.fechaNacimiento ?? null,
        fechaExpedicionDocumento: identity.fechaExpedicionDocumento ?? null,
        celular: identity.celular,
        correoElectronico: identity.correoElectronico,
        defaultAddress: identity.defaultAddress ?? null,
        defaultCityCode: identity.defaultCityCode,
        defaultDepartmentCode: identity.defaultDepartmentCode,
      };
    } catch (err: unknown) {
      prefillWarning =
        err instanceof Error
          ? err.message
          : "Completa los datos de tu perfil para cotizar.";
    }

    return {
      status: publicStatus,
      insured: insuredPrefill,
      prefillWarning,
      motorcycles: motorcycles.map((m) => ({
        id: String(m._id),
        plate: m.plate,
        brand: m.brand,
        modelLine: m.modelLine,
        year: m.year,
        displacementCc: m.displacementCc,
        fasecoldaCode: m.fasecoldaCode ?? null,
        fasecoldaValue: m.fasecoldaValue ?? null,
        chassisNumber: m.chassisNumber ?? null,
        engineNumber: m.engineNumber ?? null,
        vinOrEngineNumber: m.vinOrEngineNumber ?? null,
        isRuntVerified: Boolean(m.isRuntVerified),
        allRiskInsurer: m.allRiskInsurer ?? null,
        allRiskPolicyNumber: m.allRiskPolicyNumber ?? null,
        allRiskExpiryDate: m.allRiskExpiryDate ?? null,
      })),
    };
  }

  private async claimDailyQuoteLease(
    userId: string,
    maxPerDay: number,
  ): Promise<string> {
    const now = new Date();
    const dayKey = now.toISOString().slice(0, 10);
    const leaseUntil = new Date(now.getTime() + 60_000);

    // Ensure quota row exists atomically without failing concurrent first-time requests
    try {
      await this.quotaModel.updateOne(
        { userId, dayKey },
        {
          $setOnInsert: {
            userId,
            dayKey,
            count: 0,
            inflightUntil: null,
            expiresAt: now,
          },
        },
        { upsert: true },
      );
    } catch {
      // Concurrent upsert race on unique (userId, dayKey) is safe to proceed
    }

    const claimed = await this.quotaModel.findOneAndUpdate(
      {
        userId,
        dayKey,
        count: { $lt: maxPerDay },
        $or: [{ inflightUntil: null }, { inflightUntil: { $lte: now } }],
      },
      {
        $inc: { count: 1 },
        $set: { inflightUntil: leaseUntil, expiresAt: now },
      },
      { new: true },
    );

    if (!claimed) {
      const current = await this.quotaModel.findOne({ userId, dayKey }).lean();
      if (current && current.count >= maxPerDay) {
        throw new HttpException(
          `Has alcanzado el límite diario de ${maxPerDay} cotizaciones SURA. Intenta nuevamente mañana.`,
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
      throw new HttpException(
        "Ya tienes una cotización SURA en proceso. Espera unos segundos.",
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    return dayKey;
  }

  private async releaseQuoteLease(
    userId: string,
    dayKey: string,
  ): Promise<void> {
    await this.quotaModel.updateOne(
      { userId, dayKey },
      { $set: { inflightUntil: null } },
    );
  }

  private async resolveVehicleInput(
    userId: string,
    dto: CreateSuraQuoteDto,
  ): Promise<{
    motorcycleId: string | null;
    plate: string | null;
    fasecoldaCode: string | null;
    modelYear: number | null;
  }> {
    let plate = dto.plate?.trim().toUpperCase() || null;
    let fasecoldaCode = dto.fasecoldaCode?.trim() || null;
    let modelYear = dto.modelYear ?? null;
    let motorcycleId: string | null = null;

    if (dto.motorcycleId) {
      if (!Types.ObjectId.isValid(dto.motorcycleId)) {
        throw new BadRequestException("Identificador de motocicleta inválido.");
      }
      const moto = await this.motoModel
        .findOne({ _id: dto.motorcycleId, userId })
        .lean();
      if (!moto) {
        throw new NotFoundException(
          "Motocicleta no encontrada en tu Garaje Digital.",
        );
      }
      motorcycleId = String(moto._id);
      if (!plate && moto.plate) {
        plate = moto.plate.trim().toUpperCase();
      }
      if (!fasecoldaCode && moto.fasecoldaCode) {
        fasecoldaCode = moto.fasecoldaCode.replace(/\D/g, "");
      }
      if (!modelYear && moto.year) {
        modelYear = moto.year;
      }
    }

    return { motorcycleId, plate, fasecoldaCode, modelYear };
  }

  private buildSuraQuotePayload(params: {
    dto: CreateSuraQuoteDto;
    vehicleInput: {
      plate: string | null;
      fasecoldaCode: string | null;
      modelYear: number | null;
    };
    suraContact: ReturnType<typeof buildSuraQuoteContact>;
    producer: SuraQuoteRequestPayload["asesor"];
    policyNumber: string | null;
  }): SuraQuoteRequestPayload {
    const { dto, vehicleInput, suraContact, producer, policyNumber } = params;
    let policyPayload: SuraQuotePolicyPayload | null = null;
    if (policyNumber || dto.policyStartDate) {
      policyPayload = {
        ...(policyNumber ? { numeroPoliza: policyNumber } : {}),
        ...(dto.policyStartDate
          ? {
              fechaInicioVigencia: formatSuraLocalDateTime(dto.policyStartDate),
            }
          : {}),
      };
    }

    return {
      vehiculo: {
        placa: vehicleInput.plate,
        ...(vehicleInput.fasecoldaCode
          ? { cdFasecolda: vehicleInput.fasecoldaCode }
          : {}),
        ...(vehicleInput.modelYear
          ? { modelo: String(vehicleInput.modelYear) }
          : {}),
        cdCiudadCirculacion: dto.circulationCityCode.trim(),
        esCeroKm: Boolean(dto.isZeroKm),
        esBlindado: Boolean(dto.isArmored),
        tieneThermoKing: Boolean(dto.hasThermoKing),
        tieneGasVehicular: Boolean(dto.hasVehicularGas),
        valorAccesorios: Number(dto.accessoriesValue ?? 0),
        valorAccesoriosEspeciales: Number(dto.specialAccessoriesValue ?? 0),
      },
      asegurado: suraContact,
      asesor: producer,
      poliza: policyPayload,
    };
  }

  private resolveQuoteResultStatus(
    successCount: number,
    totalPlans: number,
  ): "quoted" | "partially_quoted" | "business_error" {
    if (successCount === 0) return "business_error";
    if (successCount === totalPlans) return "quoted";
    return "partially_quoted";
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

    if (upstream.kind === "business_error") {
      return new BadRequestException(upstream.message);
    }
    if (upstream.kind === "rate_limited") {
      return new HttpException(upstream.message, HttpStatus.TOO_MANY_REQUESTS);
    }
    return new ServiceUnavailableException(upstream.message);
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
    const vehicleInput = await this.resolveVehicleInput(userId, dto);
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

    const dayKey = await this.claimDailyQuoteLease(
      userId,
      config.maxQuotesPerUserPerDay,
    );

    try {
      const suraContact = buildSuraQuoteContact(identity);
      const suraPayload = this.buildSuraQuotePayload({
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
      const firstSuccess = plans.find((p) => p.isSuccess);
      const status = this.resolveQuoteResultStatus(successCount, plans.length);

      const city = findDaneCityByCode(dto.circulationCityCode);
      const expiresAt = new Date(
        Date.now() + config.quoteValidityDays * 24 * 60 * 60 * 1000,
      );

      const created = await this.quoteModel.create({
        userId,
        motorcycleId: vehicleInput.motorcycleId,
        modality,
        environment: config.environment,
        status,
        suraRequestId: firstSuccess?.requestId ?? upstream.requestId ?? null,
        vehicleSnapshot: {
          plate: vehicleInput.plate,
          fasecoldaCode: vehicleInput.fasecoldaCode,
          modelYear: vehicleInput.modelYear
            ? String(vehicleInput.modelYear)
            : null,
          circulationCityCode: dto.circulationCityCode.trim(),
          circulationCityName: city
            ? `${city.cityName}, ${city.departmentName}`
            : null,
          isZeroKm: Boolean(dto.isZeroKm),
          isArmored: Boolean(dto.isArmored),
          hasThermoKing: Boolean(dto.hasThermoKing),
          hasVehicularGas: Boolean(dto.hasVehicularGas),
          accessoriesValue: Number(dto.accessoriesValue ?? 0),
          specialAccessoriesValue: Number(dto.specialAccessoriesValue ?? 0),
          brand: firstSuccess?.vehicleBrand ?? null,
          line: firstSuccess?.vehicleLine ?? null,
          vehicleClass: firstSuccess?.vehicleClass ?? null,
          insuredValue: firstSuccess?.insuredValue ?? null,
        },
        insuredPiiEncrypted: encryptSensitiveField(suraContact) ?? null,
        plans,
        businessMessages: plans
          .filter((p) => !p.isSuccess)
          .flatMap((p) => p.messages),
        expiresAt,
      });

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
      await this.releaseQuoteLease(userId, dayKey);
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

    const payload: SuraSearchQuotationPayload = {};
    if (dto.idCotizacion?.trim())
      payload.idCotizacion = dto.idCotizacion.trim();
    if (dto.idSolicitud?.trim()) payload.idSolicitud = dto.idSolicitud.trim();
    if (dto.plate?.trim()) {
      payload.vehiculo = { placa: dto.plate.trim().toUpperCase() };
    }
    if (dto.documentType?.trim() && dto.documentNumber?.trim()) {
      payload.asegurado = {
        tipoIdentificacion: mapDocumentTypeToSura(dto.documentType),
        numeroIdentificacion: dto.documentNumber.trim().toUpperCase(),
      };
    }

    if (Object.keys(payload).length === 0) {
      payload.asesor = { cdAsesor: producer.cdAsesor };
    }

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
