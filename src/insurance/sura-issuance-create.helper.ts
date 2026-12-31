import {
  BadRequestException,
  ConflictException,
  HttpException,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from "@nestjs/common";
import type { ConfigService } from "@nestjs/config";
import type { Model } from "mongoose";
import type { EnvironmentConfig } from "../config/config.interface";
import type { UsersService } from "../users/users.service";
import type { NotificationsService } from "../notifications/notifications.service";
import {
  NotificationPriority,
  NotificationType,
} from "../notifications/schemas/notification.schema";
import {
  AuditSeverity,
  type SecurityAuditService,
} from "../common/audit/security-audit.service";
import type { SuraQuoteDocument } from "./schemas/sura-quote.schema";
import type { SuraPolicyIssuanceDocument } from "./schemas/sura-policy-issuance.schema";
import type {
  SuraAuditContext,
  SuraConfigService,
} from "./sura-config.service";
import type { SuraHttpClient } from "./sura-http.client";
import {
  mapPartyDtoToSuraBase,
  validateAndMapBeneficiaries,
} from "./sura-mappers.helper";
import { extractVerifiedUserInsuranceIdentity } from "./sura-user-context.helper";
import {
  buildPendingIssuanceDocumentInput,
  buildPrimaryInsuredFromKyc,
  DETERMINISTIC_ISSUANCE_REJECTION_KINDS,
  findSelectedTariff,
  isDuplicateKeyError,
  mapDeterministicRejectionToException,
  resolveHoldersForModality,
  sanitizeIssuanceForMember,
  triggerEdgeIssuanceWorkflow,
} from "./sura-issuance-payload.helper";
import type { CreateSuraIssuanceDto } from "./dto/create-sura-issuance.dto";
import type { SuraIssueRequestPayload } from "./sura.types";

export interface SuraIssuanceCreateDeps {
  quoteModel: Model<SuraQuoteDocument>;
  issuanceModel: Model<SuraPolicyIssuanceDocument>;
  usersService: UsersService;
  suraConfigService: SuraConfigService;
  suraHttpClient: SuraHttpClient;
  notificationsService: NotificationsService;
  configService: ConfigService<EnvironmentConfig>;
  securityAudit: SecurityAuditService;
  logger: Logger;
}

async function loadValidatedQuoteForIssuance(
  deps: SuraIssuanceCreateDeps,
  userId: string,
  dto: CreateSuraIssuanceDto,
) {
  if (!dto.consentAccepted) {
    throw new BadRequestException(
      "Debes aceptar la autorización de tratamiento y transmisión de datos hacia Seguros SURA (Ley 1581 de 2012).",
    );
  }

  const quote = await deps.quoteModel.findOne({ _id: dto.quoteId, userId });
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

  const { config } = await deps.suraConfigService.assertOperationalForModality(
    quote.modality,
  );

  const selected = findSelectedTariff(quote.plans, dto.numeroCotizacion);
  if (!selected) {
    throw new BadRequestException(
      "El identificador de tarifa (numeroCotizacion) no corresponde a un plan vigente de esta cotización.",
    );
  }

  return { quote, config, selected };
}

async function handleIssuanceUpstreamFailure(
  deps: SuraIssuanceCreateDeps,
  params: {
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
  },
): Promise<HttpException> {
  const { issuance, quoteId, userId, upstream, auditCtx } = params;
  await deps.securityAudit.recordEvent({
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

  if (DETERMINISTIC_ISSUANCE_REJECTION_KINDS.has(upstream.kind)) {
    await deps.issuanceModel.deleteOne({ _id: issuance._id });
    return mapDeterministicRejectionToException(upstream);
  }

  issuance.status = "error";
  issuance.suraMessage = upstream.message;
  issuance.statusHistory.push({
    status: "error",
    suraEstado: null,
    message: upstream.message,
    at: new Date(),
  });
  const reconcileWorkflowId = await triggerEdgeIssuanceWorkflow(
    deps.configService,
    deps.logger,
    String(issuance._id),
    userId,
  );
  if (reconcileWorkflowId) {
    issuance.workflowId = reconcileWorkflowId;
  }
  await issuance.save();

  return new ServiceUnavailableException(upstream.message);
}

async function createPendingIssuanceRecord(
  issuanceModel: Model<SuraPolicyIssuanceDocument>,
  params: Parameters<typeof buildPendingIssuanceDocumentInput>[0],
): Promise<SuraPolicyIssuanceDocument> {
  try {
    return await issuanceModel.create(
      buildPendingIssuanceDocumentInput(params),
    );
  } catch (err: unknown) {
    if (isDuplicateKeyError(err)) {
      throw new ConflictException(
        "Ya existe una solicitud de expedición registrada para esta cotización SURA.",
      );
    }
    throw err;
  }
}

export async function executeCreateIssuance(
  deps: SuraIssuanceCreateDeps,
  userId: string,
  dto: CreateSuraIssuanceDto,
  auditCtx: SuraAuditContext,
): Promise<Record<string, unknown>> {
  const { quote, config, selected } = await loadValidatedQuoteForIssuance(
    deps,
    userId,
    dto,
  );

  const user = await deps.usersService.findById(userId);
  if (!user) {
    throw new NotFoundException("Usuario no encontrado.");
  }
  const identity = extractVerifiedUserInsuranceIdentity(user);
  const primaryInsured = buildPrimaryInsuredFromKyc(identity, dto);
  const extraInsureds = (dto.additionalInsureds ?? []).map((p) =>
    mapPartyDtoToSuraBase(p, false),
  );
  const asegurados = [primaryInsured, ...extraInsureds];

  const tomadores = resolveHoldersForModality({
    modality: quote.modality,
    config,
    suraConfigService: deps.suraConfigService,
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

  const issuance = await createPendingIssuanceRecord(deps.issuanceModel, {
    userId,
    quote,
    selected,
    cleanPlate,
    numeroCotizacion: trimmedQuoteNumber,
    vehiclePayload,
    partiesPayload: { tomadores, asegurados, beneficiarios },
  });

  const upstream = await deps.suraHttpClient.issuePolicy(issuePayload);
  if (!upstream.ok) {
    throw await handleIssuanceUpstreamFailure(deps, {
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

  const workflowId = await triggerEdgeIssuanceWorkflow(
    deps.configService,
    deps.logger,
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

  await deps.notificationsService.create({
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

  await deps.securityAudit.recordEvent({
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

  return sanitizeIssuanceForMember(issuance);
}
