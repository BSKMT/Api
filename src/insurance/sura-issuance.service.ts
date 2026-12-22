import {
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { InjectModel } from "@nestjs/mongoose";
import { Model, Types } from "mongoose";
import type { EnvironmentConfig } from "../config/config.interface";
import { UsersService } from "../users/users.service";
import {
  GarageMotorcycle,
  GarageMotorcycleDocument,
} from "../garage/schemas/garage-motorcycle.schema";
import { NotificationsService } from "../notifications/notifications.service";
import {
  NotificationPriority,
  NotificationType,
} from "../notifications/schemas/notification.schema";
import { KvCacheService } from "../kv/kv-cache.service";
import { encryptSensitiveField } from "../common/crypto/field-encryption.helper";
import { sanitizeForLog } from "../common/utils/log-redact.util";
import {
  AuditSeverity,
  SecurityAuditService,
} from "../common/audit/security-audit.service";
import { SuraQuote, SuraQuoteDocument } from "./schemas/sura-quote.schema";
import {
  SuraPolicyIssuance,
  SuraPolicyIssuanceDocument,
} from "./schemas/sura-policy-issuance.schema";
import {
  SuraConfigService,
  type SuraAuditContext,
} from "./sura-config.service";
import { SuraHttpClient } from "./sura-http.client";
import {
  formatSuraLocalDateTime,
  mapPartyDtoToSuraBase,
  mapSuraEstadoToInternalStatus,
  validateAndMapBeneficiaries,
  validateAndMapHolders,
} from "./sura-mappers.helper";
import { extractVerifiedUserInsuranceIdentity } from "./sura-user-context.helper";
import type { CreateSuraIssuanceDto } from "./dto/create-sura-issuance.dto";
import type {
  NormalizedSuraPlan,
  NormalizedSuraTariff,
  SuraBasePartyPayload,
  SuraIssuanceStatus,
  SuraIssueRequestPayload,
  SuraPolicyHolderPayload,
} from "./sura.types";

const EDGE_WORKFLOW_START_URL =
  "https://edge.bskmt.com/workflows/sura-issuance/start";
const MAX_LIST_LIMIT = 100;
const REFRESH_COOLDOWN_SECONDS = 30;
const SWEEP_BATCH_LIMIT = 25;

function findSelectedTariff(
  plans: NormalizedSuraPlan[],
  numeroCotizacion: string,
): { plan: NormalizedSuraPlan; tariff: NormalizedSuraTariff } | null {
  for (const plan of plans) {
    if (!plan.isSuccess) continue;
    const tariff = plan.tariffs.find(
      (t) => t.idCotizacion === numeroCotizacion,
    );
    if (tariff) {
      return { plan, tariff };
    }
  }
  return null;
}

function parseOptionalDate(raw?: string | null): Date | null {
  if (!raw) return null;
  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function isDuplicateKeyError(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: number }).code === 11000
  );
}

@Injectable()
export class SuraIssuanceService {
  private readonly logger = new Logger(SuraIssuanceService.name);

  constructor(
    @InjectModel(SuraQuote.name)
    private readonly quoteModel: Model<SuraQuoteDocument>,
    @InjectModel(SuraPolicyIssuance.name)
    private readonly issuanceModel: Model<SuraPolicyIssuanceDocument>,
    @InjectModel(GarageMotorcycle.name)
    private readonly motoModel: Model<GarageMotorcycleDocument>,
    private readonly usersService: UsersService,
    private readonly suraConfigService: SuraConfigService,
    private readonly suraHttpClient: SuraHttpClient,
    private readonly notificationsService: NotificationsService,
    private readonly kvCache: KvCacheService,
    private readonly configService: ConfigService<EnvironmentConfig>,
    private readonly securityAudit: SecurityAuditService,
  ) {}

  private sanitizeForMember(
    doc: SuraPolicyIssuanceDocument,
  ): Record<string, unknown> {
    const json = doc.toJSON() as unknown as Record<string, unknown>;
    delete json["internalNotes"];
    delete json["assignedGestorId"];
    return json;
  }

  private async triggerEdgeIssuanceWorkflow(
    issuanceId: string,
    userId: string,
  ): Promise<string | null> {
    const internalSecret = this.configService
      .get<string>("INTERNAL_EDGE_SECRET", { infer: true })
      ?.trim();
    if (!internalSecret) {
      return null;
    }

    try {
      const res = await fetch(EDGE_WORKFLOW_START_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-edge-secret": internalSecret,
        },
        body: JSON.stringify({ issuanceId, userId }),
        redirect: "manual",
        signal: AbortSignal.timeout(8_000),
      });
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        this.logger.warn(
          `Edge SuraIssuanceWorkflow start returned HTTP ${res.status}`,
        );
        return null;
      }
      const data = (await res.json()) as { workflowId?: string };
      return data.workflowId ?? null;
    } catch (err: unknown) {
      this.logger.warn(
        `Failed to start Edge SuraIssuanceWorkflow: ${sanitizeForLog(err instanceof Error ? err.message : String(err))}`,
      );
      return null;
    }
  }

  private buildPrimaryInsuredFromKyc(
    identity: ReturnType<typeof extractVerifiedUserInsuranceIdentity>,
    dto: CreateSuraIssuanceDto,
  ): SuraBasePartyPayload {
    if (!identity.fechaNacimiento && identity.suraDocumentType !== "A") {
      throw new BadRequestException(
        "Debes registrar tu fecha de nacimiento en tu Perfil para expedir la póliza SURA.",
      );
    }

    return {
      tipoIdentificacion: identity.suraDocumentType,
      numeroIdentificacion: identity.documentNumber,
      primerNombre: identity.primerNombre,
      ...(identity.segundoNombre
        ? { segundoNombre: identity.segundoNombre }
        : {}),
      primerApellido: identity.primerApellido,
      ...(identity.segundoApellido
        ? { segundoApellido: identity.segundoApellido }
        : {}),
      ...(identity.fechaNacimiento
        ? { fechaNacimiento: identity.fechaNacimiento }
        : {}),
      celular: identity.celular,
      correoElectronico: identity.correoElectronico,
      direccion: {
        detalleDireccion: dto.insuredAddress.detalleDireccion.trim(),
        departamento: dto.insuredAddress.departamento.trim().toUpperCase(),
        ciudad: dto.insuredAddress.ciudad.trim(),
      },
    };
  }

  private resolveHoldersForModality(params: {
    modality: "individual" | "convenio" | "colectiva";
    config: Awaited<ReturnType<SuraConfigService["getOrCreateConfig"]>>;
    primaryInsured: SuraBasePartyPayload;
    identity: ReturnType<typeof extractVerifiedUserInsuranceIdentity>;
    dto: CreateSuraIssuanceDto;
  }): SuraPolicyHolderPayload[] {
    if (params.modality === "colectiva") {
      const masterHolder =
        this.suraConfigService.getDecryptedCollectiveMasterHolder(
          params.config,
        );
      if (!masterHolder) {
        throw new ServiceUnavailableException(
          "Falta configurar el tomador de la póliza master colectiva SURA en Superadmin.",
        );
      }
      return [{ ...masterHolder, esTomadorPrincipal: true }];
    }

    if (
      params.dto.holderSameAsInsured !== false &&
      (!params.dto.tomadores || params.dto.tomadores.length === 0)
    ) {
      const expDate = formatSuraLocalDateTime(
        params.dto.insuredDocumentExpeditionDate ||
          params.identity.fechaExpedicionDocumento,
      );
      if (!expDate) {
        throw new BadRequestException(
          "Para expedir como tomador, SURA exige la fecha de expedición de tu documento de identidad.",
        );
      }
      return [
        {
          ...params.primaryInsured,
          esTomadorPrincipal: true,
          fechaExpedicionDocumento: expDate,
          codigoNacionalidad: (params.dto.insuredNationalityCode || "CO")
            .trim()
            .toUpperCase(),
        },
      ];
    }

    return validateAndMapHolders(params.dto.tomadores ?? []);
  }

  private async loadValidatedQuoteForIssuance(
    userId: string,
    dto: CreateSuraIssuanceDto,
  ) {
    if (!dto.consentAccepted) {
      throw new BadRequestException(
        "Debes aceptar la autorización de tratamiento y transmisión de datos hacia Seguros SURA (Ley 1581 de 2012).",
      );
    }

    const quote = await this.quoteModel.findOne({ _id: dto.quoteId, userId });
    if (!quote) {
      throw new NotFoundException("Cotización SURA no encontrada.");
    }
    if (quote.status === "issued" || quote.issuedIssuanceId) {
      throw new ConflictException(
        "Esta cotización SURA ya tiene una solicitud de expedición activa o emitida.",
      );
    }
    if (quote.expiresAt.getTime() < Date.now()) {
      quote.status = "expired";
      await quote.save();
      throw new BadRequestException(
        "Esta cotización SURA ya expiró. Genera una nueva cotización antes de expedir.",
      );
    }

    const { config } =
      await this.suraConfigService.assertOperationalForModality(quote.modality);

    const selected = findSelectedTariff(quote.plans, dto.numeroCotizacion);
    if (!selected) {
      throw new BadRequestException(
        "El identificador de tarifa (numeroCotizacion) no corresponde a un plan vigente de esta cotización.",
      );
    }

    return { quote, config, selected };
  }

  private async handleIssuanceUpstreamFailure(params: {
    issuance: SuraPolicyIssuanceDocument;
    quoteId: string;
    userId: string;
    upstream: {
      kind: string;
      status: number;
      requestId: string | null;
      message: string;
    };
    auditCtx: SuraAuditContext;
  }): Promise<HttpException> {
    const { issuance, quoteId, userId, upstream, auditCtx } = params;
    await this.securityAudit.recordEvent({
      requestId: auditCtx.requestId,
      eventType: "SURA_ISSUANCE_FAILED",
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
        quoteId,
        kind: upstream.kind,
        suraRequestId: upstream.requestId,
      },
    });

    const deterministicRejectionKinds = new Set([
      "business_error",
      "not_found",
      "rate_limited",
      "unauthorized",
      "not_configured",
    ]);
    if (deterministicRejectionKinds.has(upstream.kind)) {
      await this.issuanceModel.deleteOne({ _id: issuance._id });
      if (upstream.kind === "business_error" || upstream.kind === "not_found") {
        return new BadRequestException(upstream.message);
      }
      if (upstream.kind === "rate_limited") {
        return new HttpException(
          upstream.message,
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
      return new ServiceUnavailableException(upstream.message);
    }

    issuance.status = "error";
    issuance.suraMessage = upstream.message;
    issuance.statusHistory.push({
      status: "error",
      suraEstado: null,
      message: upstream.message,
      at: new Date(),
    });
    const reconcileWorkflowId = await this.triggerEdgeIssuanceWorkflow(
      String(issuance._id),
      userId,
    );
    if (reconcileWorkflowId) {
      issuance.workflowId = reconcileWorkflowId;
    }
    await issuance.save();

    return new ServiceUnavailableException(upstream.message);
  }

  private async createPendingIssuanceRecord(params: {
    userId: string;
    quote: SuraQuoteDocument;
    selected: NonNullable<ReturnType<typeof findSelectedTariff>>;
    cleanPlate: string;
    numeroCotizacion: string;
    vehiclePayload: SuraIssueRequestPayload["infoVehiculo"];
    partiesPayload: {
      tomadores: SuraIssueRequestPayload["tomadores"];
      asegurados: SuraIssueRequestPayload["asegurados"];
      beneficiarios: SuraIssueRequestPayload["beneficiarios"];
    };
  }): Promise<SuraPolicyIssuanceDocument> {
    const {
      userId,
      quote,
      selected,
      cleanPlate,
      numeroCotizacion,
      vehiclePayload,
      partiesPayload,
    } = params;
    try {
      return await this.issuanceModel.create({
        userId,
        quoteId: String(quote._id),
        motorcycleId: quote.motorcycleId ?? null,
        numeroCotizacion,
        modality: quote.modality,
        environment: quote.environment,
        planCode: selected.plan.planCode,
        planName: selected.plan.planName,
        paymentPlanDescription: selected.tariff.paymentDescription,
        totalPremium: selected.tariff.totalPremium,
        platePreview: cleanPlate,
        vehicleSummary:
          [selected.plan.vehicleBrand, selected.plan.vehicleLine]
            .filter(Boolean)
            .join(" ") || null,
        status: "issuing",
        policyStartDate: parseOptionalDate(selected.plan.effectiveStart),
        policyEndDate: parseOptionalDate(selected.plan.effectiveEnd),
        vehiclePiiEncrypted: encryptSensitiveField(vehiclePayload) ?? null,
        partiesPiiEncrypted: encryptSensitiveField(partiesPayload) ?? null,
        statusHistory: [
          {
            status: "issuing",
            suraEstado: null,
            message: "Iniciando radicación ante Seguros SURA",
            at: new Date(),
          },
        ],
      });
    } catch (err: unknown) {
      if (isDuplicateKeyError(err)) {
        throw new ConflictException(
          "Ya existe una solicitud de expedición registrada para esta cotización SURA.",
        );
      }
      throw err;
    }
  }

  async createIssuance(
    userId: string,
    dto: CreateSuraIssuanceDto,
    auditCtx: SuraAuditContext,
  ): Promise<Record<string, unknown>> {
    const { quote, config, selected } =
      await this.loadValidatedQuoteForIssuance(userId, dto);

    const user = await this.usersService.findById(userId);
    if (!user) {
      throw new NotFoundException("Usuario no encontrado.");
    }
    const identity = extractVerifiedUserInsuranceIdentity(user);
    const primaryInsured = this.buildPrimaryInsuredFromKyc(identity, dto);
    const extraInsureds = (dto.additionalInsureds ?? []).map((p) =>
      mapPartyDtoToSuraBase(p, false),
    );
    const asegurados = [primaryInsured, ...extraInsureds];

    const tomadores = this.resolveHoldersForModality({
      modality: quote.modality,
      config,
      primaryInsured,
      identity,
      dto,
    });
    const beneficiarios = validateAndMapBeneficiaries(dto.beneficiarios);

    const cleanPlate = dto.plate.trim().toUpperCase();
    const vehiclePayload = {
      placa: cleanPlate,
      chasis: dto.chassis.trim().toUpperCase(),
      motor: dto.engine.trim().toUpperCase(),
      tieneRemolque: Boolean(dto.hasTrailer),
      transportaCombustible: Boolean(dto.transportsFuel),
    };
    const trimmedQuoteNumber = dto.numeroCotizacion.trim();

    const issuePayload: SuraIssueRequestPayload = {
      numeroCotizacion: trimmedQuoteNumber,
      infoVehiculo: vehiclePayload,
      tomadores,
      asegurados,
      ...(beneficiarios ? { beneficiarios } : {}),
    };

    const issuance = await this.createPendingIssuanceRecord({
      userId,
      quote,
      selected,
      cleanPlate,
      numeroCotizacion: trimmedQuoteNumber,
      vehiclePayload,
      partiesPayload: { tomadores, asegurados, beneficiarios },
    });

    const upstream = await this.suraHttpClient.issuePolicy(issuePayload);
    if (!upstream.ok) {
      throw await this.handleIssuanceUpstreamFailure({
        issuance,
        quoteId: String(quote._id),
        userId,
        upstream,
        auditCtx,
      });
    }

    issuance.status = "submitted";
    issuance.suraEstado = upstream.data?.codigoResultado ?? "Exitoso";
    issuance.suraMessage =
      upstream.data?.mensaje ?? "Solicitud de expedición enviada a SURA.";
    issuance.statusHistory.push({
      status: "submitted",
      suraEstado: issuance.suraEstado,
      message: issuance.suraMessage,
      at: new Date(),
    });

    const workflowId = await this.triggerEdgeIssuanceWorkflow(
      String(issuance._id),
      userId,
    );
    if (workflowId) {
      issuance.workflowId = workflowId;
    }
    await issuance.save();

    quote.status = "issued";
    quote.issuedIssuanceId = String(issuance._id);
    await quote.save();

    await this.notificationsService.create({
      userId,
      type: NotificationType.INSURANCE_ISSUANCE_SUBMITTED,
      title: "Solicitud de póliza SURA radicada",
      message: `Radicamos tu solicitud de seguro ${issuance.planName} ante Seguros SURA. Te notificaremos en cuanto cambie el estado o se emita la póliza.`,
      priority: NotificationPriority.MEDIUM,
      relatedReference: issuance.numeroCotizacion,
      notifyCategory: "Seguros",
      metadata: {
        issuanceId: String(issuance._id),
        planName: issuance.planName,
      },
    });

    await this.securityAudit.recordEvent({
      requestId: auditCtx.requestId,
      eventType: "SURA_ISSUANCE_SUBMITTED",
      severity: AuditSeverity.INFO,
      clientIp: auditCtx.clientIp,
      method: auditCtx.method,
      path: auditCtx.path,
      statusCode: 201,
      userId,
      userAgent: auditCtx.userAgent,
      details: {
        issuanceId: String(issuance._id),
        modality: issuance.modality,
        planCode: issuance.planCode,
        workflowStarted: Boolean(workflowId),
      },
    });

    return this.sanitizeForMember(issuance);
  }

  private async syncMotorcycleAllRiskIfLinked(
    issuance: SuraPolicyIssuanceDocument,
    assistancePhone: string,
  ): Promise<boolean> {
    if (issuance.garageSyncedAt) return true;

    let moto: GarageMotorcycleDocument | null = null;
    if (
      issuance.motorcycleId &&
      Types.ObjectId.isValid(issuance.motorcycleId)
    ) {
      moto = await this.motoModel.findOne({
        _id: issuance.motorcycleId,
        userId: issuance.userId,
      });
    } else if (issuance.platePreview) {
      moto = await this.motoModel.findOne({
        userId: issuance.userId,
        plate: issuance.platePreview,
      });
    }

    if (!moto) return false;

    moto.allRiskInsurer = "Seguros SURA";
    moto.allRiskPolicyNumber =
      issuance.policyNumber || issuance.numeroJob || issuance.numeroCotizacion;
    if (issuance.policyEndDate) {
      moto.allRiskExpiryDate = issuance.policyEndDate;
    }
    moto.allRiskAssistancePhone = assistancePhone || "#888";
    await moto.save();

    issuance.garageSyncedAt = new Date();
    return true;
  }

  private async handlePollUpstreamFailure(
    issuance: SuraPolicyIssuanceDocument,
    upstream: { kind: string; message: string },
    now: Date,
  ) {
    if (
      upstream.kind === "not_found" &&
      (issuance.status === "error" || issuance.status === "issuing")
    ) {
      await this.issuanceModel.findOneAndUpdate(
        { _id: issuance._id, status: { $in: ["error", "issuing"] } },
        {
          $set: {
            status: "expired",
            suraMessage: upstream.message,
            lastPolledAt: now,
          },
          $inc: { pollAttempts: 1 },
        },
      );
      return {
        issuanceId: String(issuance._id),
        status: "expired" as SuraIssuanceStatus,
        suraEstado: null,
        numeroJob: null,
        policyNumber: null,
        impedimentos: [] as string[],
        isTerminal: true,
        garageSynced: false,
      };
    }

    await this.issuanceModel.updateOne(
      { _id: issuance._id },
      { $inc: { pollAttempts: 1 }, $set: { lastPolledAt: now } },
    );
    if (upstream.kind === "rate_limited") {
      throw new HttpException(upstream.message, HttpStatus.TOO_MANY_REQUESTS);
    }
    throw new ServiceUnavailableException(upstream.message);
  }

  private async handlePolicyIssuedTransition(params: {
    previousDoc: SuraPolicyIssuanceDocument;
    issuanceId: string;
    nextPolicyNumber: string | null;
    nextNumeroJob: string | null;
    requestId: string | null;
  }): Promise<boolean> {
    const {
      previousDoc,
      issuanceId,
      nextPolicyNumber,
      nextNumeroJob,
      requestId,
    } = params;
    let garageSynced = Boolean(previousDoc.garageSyncedAt);
    const latestDoc = await this.issuanceModel.findById(previousDoc._id);
    if (latestDoc) {
      const config = await this.suraConfigService.getOrCreateConfig();
      garageSynced = await this.syncMotorcycleAllRiskIfLinked(
        latestDoc,
        config.suraAssistancePhone,
      );
      if (garageSynced) {
        await latestDoc.save();
      }
    }

    const policyRef = nextPolicyNumber ? ` (No. ${nextPolicyNumber})` : "";
    const garageNote = garageSynced
      ? " Actualizamos tu Garaje Digital automáticamente."
      : "";

    await this.notificationsService.create({
      userId: previousDoc.userId,
      type: NotificationType.INSURANCE_POLICY_ISSUED,
      title: "Tu póliza SURA fue expedida",
      message: `Seguros SURA expidió tu póliza ${previousDoc.planName}${policyRef}.${garageNote}`,
      priority: NotificationPriority.HIGH,
      relatedReference: previousDoc.numeroCotizacion,
      notifyCategory: "Seguros",
      metadata: {
        issuanceId: String(previousDoc._id),
        policyNumber: nextPolicyNumber,
        garageSynced,
      },
    });
    await this.securityAudit.recordEvent({
      requestId: requestId || `poll-${issuanceId}`,
      eventType: "SURA_ISSUANCE_ISSUED",
      severity: AuditSeverity.INFO,
      clientIp: "internal-edge",
      method: "POST",
      path: `/api/internal/insurance/sura/${issuanceId}/poll-status`,
      statusCode: 200,
      userId: previousDoc.userId,
      details: {
        issuanceId: String(previousDoc._id),
        numeroJob: nextNumeroJob,
        garageSynced,
      },
    });

    return garageSynced;
  }

  private async handlePolicyImpedimentsTransition(params: {
    previousDoc: SuraPolicyIssuanceDocument;
    issuanceId: string;
    impedimentsCount: number;
    requestId: string | null;
  }): Promise<void> {
    const { previousDoc, issuanceId, impedimentsCount, requestId } = params;
    await this.notificationsService.create({
      userId: previousDoc.userId,
      type: NotificationType.INSURANCE_ISSUANCE_IMPEDIMENTS,
      title: "Tu solicitud SURA requiere gestión adicional",
      message: `Seguros SURA reportó validaciones pendientes para tu póliza ${previousDoc.planName}. Revisa los detalles en Mis Seguros o solicita apoyo de un asesor BSKMT.`,
      priority: NotificationPriority.HIGH,
      relatedReference: previousDoc.numeroCotizacion,
      notifyCategory: "Seguros",
      metadata: {
        issuanceId: String(previousDoc._id),
        impedimentsCount,
      },
    });
    await this.securityAudit.recordEvent({
      requestId: requestId || `poll-${issuanceId}`,
      eventType: "SURA_ISSUANCE_IMPEDIMENTS",
      severity: AuditSeverity.WARN,
      clientIp: "internal-edge",
      method: "POST",
      path: `/api/internal/insurance/sura/${issuanceId}/poll-status`,
      statusCode: 200,
      userId: previousDoc.userId,
      details: {
        issuanceId: String(previousDoc._id),
        impedimentsCount,
      },
    });
  }

  async pollIssuanceStatus(issuanceId: string): Promise<{
    issuanceId: string;
    status: SuraIssuanceStatus;
    suraEstado: string | null;
    numeroJob: string | null;
    policyNumber: string | null;
    impedimentos: string[];
    isTerminal: boolean;
    garageSynced: boolean;
  }> {
    if (!Types.ObjectId.isValid(issuanceId)) {
      throw new BadRequestException("Identificador de expedición inválido.");
    }
    const issuance = await this.issuanceModel.findById(issuanceId);
    if (!issuance) {
      throw new NotFoundException("Solicitud de expedición no encontrada.");
    }

    const terminalStatuses = new Set<SuraIssuanceStatus>([
      "issued",
      "rejected",
      "expired",
    ]);
    if (terminalStatuses.has(issuance.status)) {
      return {
        issuanceId: String(issuance._id),
        status: issuance.status,
        suraEstado: issuance.suraEstado,
        numeroJob: issuance.numeroJob,
        policyNumber: issuance.policyNumber,
        impedimentos: issuance.impedimentos,
        isTerminal: true,
        garageSynced: Boolean(issuance.garageSyncedAt),
      };
    }

    const upstream = await this.suraHttpClient.getIssuanceStatus(
      issuance.numeroCotizacion,
    );
    const now = new Date();

    if (!upstream.ok) {
      return this.handlePollUpstreamFailure(issuance, upstream, now);
    }

    const rawImpedimentos = Array.isArray(upstream.data?.impedimentos)
      ? upstream.data.impedimentos
          .map((i) => i?.descripcion?.trim() ?? "")
          .filter(Boolean)
      : [];

    const mapped = mapSuraEstadoToInternalStatus(
      upstream.data?.estado,
      rawImpedimentos,
    );
    const nextSuraEstado = upstream.data?.estado?.trim() || issuance.suraEstado;
    const nextSuraMessage =
      upstream.data?.mensaje?.trim() || issuance.suraMessage;
    const nextNumeroJob =
      upstream.data?.numeroJob?.trim() || issuance.numeroJob;
    const nextPolicyNumber =
      upstream.data?.numeroPoliza?.trim() || issuance.policyNumber;

    const previousDoc = await this.issuanceModel.findOneAndUpdate(
      {
        _id: issuance._id,
        status: { $nin: ["issued", "rejected", "expired"] },
      },
      {
        $set: {
          status: mapped.status,
          suraEstado: nextSuraEstado,
          suraMessage: nextSuraMessage,
          numeroJob: nextNumeroJob,
          policyNumber: nextPolicyNumber,
          impedimentos: rawImpedimentos,
          lastPolledAt: now,
        },
        $inc: { pollAttempts: 1 },
        $push: {
          statusHistory: {
            status: mapped.status,
            suraEstado: nextSuraEstado,
            message: nextSuraMessage,
            at: now,
          },
        },
      },
      { new: false },
    );

    if (!previousDoc) {
      const latest = await this.issuanceModel.findById(issuance._id);
      return {
        issuanceId: String(issuance._id),
        status: latest?.status ?? "issued",
        suraEstado: latest?.suraEstado ?? nextSuraEstado,
        numeroJob: latest?.numeroJob ?? nextNumeroJob,
        policyNumber: latest?.policyNumber ?? nextPolicyNumber,
        impedimentos: latest?.impedimentos ?? rawImpedimentos,
        isTerminal: true,
        garageSynced: Boolean(latest?.garageSyncedAt),
      };
    }

    let garageSynced = Boolean(previousDoc.garageSyncedAt);
    if (mapped.status === "issued" && previousDoc.status !== "issued") {
      garageSynced = await this.handlePolicyIssuedTransition({
        previousDoc,
        issuanceId,
        nextPolicyNumber,
        nextNumeroJob,
        requestId: upstream.requestId,
      });
    } else if (
      mapped.status === "impediments" &&
      previousDoc.status !== "impediments"
    ) {
      await this.handlePolicyImpedimentsTransition({
        previousDoc,
        issuanceId,
        impedimentsCount: rawImpedimentos.length,
        requestId: upstream.requestId,
      });
    }

    return {
      issuanceId: String(previousDoc._id),
      status: mapped.status,
      suraEstado: nextSuraEstado,
      numeroJob: nextNumeroJob,
      policyNumber: nextPolicyNumber,
      impedimentos: rawImpedimentos,
      isTerminal: mapped.isTerminal,
      garageSynced,
    };
  }

  async refreshForMember(
    userId: string,
    issuanceId: string,
  ): Promise<Record<string, unknown>> {
    if (!Types.ObjectId.isValid(issuanceId)) {
      throw new BadRequestException("Identificador de expedición inválido.");
    }
    const owned = await this.issuanceModel.findOne({ _id: issuanceId, userId });
    if (!owned) {
      throw new NotFoundException("Expedición SURA no encontrada.");
    }

    const cooldownKey = `sura:poll:cooldown:${issuanceId}`;
    const cooling = await this.kvCache.get<string>(cooldownKey, true);
    if (cooling) {
      return this.sanitizeForMember(owned);
    }
    await this.kvCache.set(cooldownKey, "1", REFRESH_COOLDOWN_SECONDS, true);
    await this.pollIssuanceStatus(issuanceId);

    const updated = await this.issuanceModel.findOne({
      _id: issuanceId,
      userId,
    });
    return updated
      ? this.sanitizeForMember(updated)
      : this.sanitizeForMember(owned);
  }

  async listMemberIssuances(
    userId: string,
    limit = 20,
  ): Promise<Record<string, unknown>[]> {
    const safeLimit = Math.min(Math.max(1, limit), MAX_LIST_LIMIT);
    const items = await this.issuanceModel
      .find({ userId })
      .sort({ createdAt: -1 })
      .limit(safeLimit);
    return items.map((doc) => this.sanitizeForMember(doc));
  }

  async getMemberIssuanceById(
    userId: string,
    issuanceId: string,
  ): Promise<Record<string, unknown>> {
    if (!Types.ObjectId.isValid(issuanceId)) {
      throw new BadRequestException("Identificador de expedición inválido.");
    }
    const item = await this.issuanceModel.findOne({ _id: issuanceId, userId });
    if (!item) {
      throw new NotFoundException("Expedición SURA no encontrada.");
    }
    return this.sanitizeForMember(item);
  }

  async sweepPendingIssuances(): Promise<{
    scanned: number;
    updated: number;
    errors: number;
  }> {
    const staleThreshold = new Date(Date.now() - 10 * 60 * 1000);
    const strandedIssuingThreshold = new Date(Date.now() - 2 * 60 * 1000);
    const pending = await this.issuanceModel
      .find({
        $or: [
          {
            status: {
              $in: ["submitted", "in_evaluation", "impediments", "error"],
            },
            $or: [
              { lastPolledAt: null },
              { lastPolledAt: { $lte: staleThreshold } },
            ],
          },
          {
            status: "issuing",
            createdAt: { $lte: strandedIssuingThreshold },
          },
        ],
      })
      .sort({ lastPolledAt: 1 })
      .limit(SWEEP_BATCH_LIMIT)
      .select("_id")
      .lean();

    let updated = 0;
    let errors = 0;
    for (const row of pending) {
      try {
        await this.pollIssuanceStatus(String(row._id));
        updated++;
      } catch (err: unknown) {
        errors++;
        this.logger.warn(
          `Cron sweep error for issuance ${String(row._id)}: ${sanitizeForLog(err instanceof Error ? err.message : String(err))}`,
        );
      }
    }
    return { scanned: pending.length, updated, errors };
  }

  async listOpsIssuances(filters: {
    status?: string;
    modality?: string;
    limit?: number;
  }): Promise<Record<string, unknown>[]> {
    const query: Record<string, unknown> = {};
    if (
      filters.status &&
      [
        "issuing",
        "submitted",
        "in_evaluation",
        "impediments",
        "issued",
        "rejected",
        "expired",
        "error",
      ].includes(filters.status)
    ) {
      query.status = filters.status;
    }
    if (
      filters.modality &&
      ["individual", "convenio", "colectiva"].includes(filters.modality)
    ) {
      query.modality = filters.modality;
    }
    const safeLimit = Math.min(
      Math.max(1, filters.limit ?? 50),
      MAX_LIST_LIMIT,
    );
    const rows = await this.issuanceModel
      .find(query)
      .sort({ createdAt: -1 })
      .limit(safeLimit);
    return rows.map((r) => r.toJSON() as unknown as Record<string, unknown>);
  }

  async addInternalNote(
    issuanceId: string,
    authorId: string,
    authorName: string,
    note: string,
  ): Promise<Record<string, unknown>> {
    if (!Types.ObjectId.isValid(issuanceId)) {
      throw new BadRequestException("Identificador de expedición inválido.");
    }
    const updated = await this.issuanceModel.findByIdAndUpdate(
      issuanceId,
      {
        $push: {
          internalNotes: {
            authorId,
            authorName: authorName.trim().slice(0, 120) || "Staff BSKMT",
            note: note.trim(),
            createdAt: new Date(),
          },
        },
      },
      { new: true },
    );
    if (!updated) {
      throw new NotFoundException("Expedición SURA no encontrada.");
    }
    return updated.toJSON() as unknown as Record<string, unknown>;
  }

  async assignGestor(
    issuanceId: string,
    gestorUserId: string | null,
  ): Promise<Record<string, unknown>> {
    if (!Types.ObjectId.isValid(issuanceId)) {
      throw new BadRequestException("Identificador de expedición inválido.");
    }
    const updated = await this.issuanceModel.findByIdAndUpdate(
      issuanceId,
      { $set: { assignedGestorId: gestorUserId } },
      { new: true },
    );
    if (!updated) {
      throw new NotFoundException("Expedición SURA no encontrada.");
    }
    return updated.toJSON() as unknown as Record<string, unknown>;
  }

  async getAdminMetrics(): Promise<Record<string, unknown>> {
    const [totalQuotes, quotesByModality, issuancesByStatus, recentQuotes] =
      await Promise.all([
        this.quoteModel.countDocuments(),
        this.quoteModel.aggregate<{ _id: string; count: number }>([
          { $group: { _id: "$modality", count: { $sum: 1 } } },
        ]),
        this.issuanceModel.aggregate<{
          _id: string;
          count: number;
          totalPremium: number;
        }>([
          {
            $group: {
              _id: "$status",
              count: { $sum: 1 },
              totalPremium: { $sum: "$totalPremium" },
            },
          },
        ]),
        this.quoteModel.find().sort({ createdAt: -1 }).limit(20),
      ]);

    const statusCounts: Record<string, number> = {};
    let totalIssuances = 0;
    let issuedPremiumVolume = 0;
    for (const row of issuancesByStatus) {
      statusCounts[row._id] = row.count;
      totalIssuances += row.count;
      if (row._id === "issued") {
        issuedPremiumVolume = row.totalPremium;
      }
    }

    const modalityCounts: Record<string, number> = {
      individual: 0,
      convenio: 0,
      colectiva: 0,
    };
    for (const row of quotesByModality) {
      if (row._id in modalityCounts) {
        modalityCounts[row._id] = row.count;
      }
    }

    return {
      totalQuotes,
      totalIssuances,
      issuedCount: statusCounts.issued ?? 0,
      impedimentsCount: statusCounts.impediments ?? 0,
      inEvaluationCount:
        (statusCounts.submitted ?? 0) + (statusCounts.in_evaluation ?? 0),
      issuedPremiumVolume,
      conversionRatePercent:
        totalQuotes > 0
          ? Number(
              (((statusCounts.issued ?? 0) / totalQuotes) * 100).toFixed(1),
            )
          : 0,
      byStatus: statusCounts,
      byModality: modalityCounts,
      recentQuotes: recentQuotes.map((q) => ({
        id: String(q._id),
        userId: q.userId,
        modality: q.modality,
        status: q.status,
        plate: q.vehicleSnapshot?.plate ?? null,
        city: q.vehicleSnapshot?.circulationCityName ?? null,
        plansCount: q.plans.filter((p) => p.isSuccess).length,
        createdAt: q.createdAt,
      })),
    };
  }
}
