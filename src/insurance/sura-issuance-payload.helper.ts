import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Logger,
  ServiceUnavailableException,
} from "@nestjs/common";
import type { ConfigService } from "@nestjs/config";
import type { EnvironmentConfig } from "../config/config.interface";
import { encryptSensitiveField } from "../common/crypto/field-encryption.helper";
import { sanitizeForLog } from "../common/utils/log-redact.util";
import type { SuraQuoteDocument } from "./schemas/sura-quote.schema";
import type { SuraPolicyIssuanceDocument } from "./schemas/sura-policy-issuance.schema";
import type { SuraConfigService } from "./sura-config.service";
import {
  formatSuraLocalDateTime,
  validateAndMapHolders,
} from "./sura-mappers.helper";
import type { extractVerifiedUserInsuranceIdentity } from "./sura-user-context.helper";
import type { CreateSuraIssuanceDto } from "./dto/create-sura-issuance.dto";
import type {
  NormalizedSuraPlan,
  NormalizedSuraTariff,
  SuraBasePartyPayload,
  SuraIssueRequestPayload,
  SuraPolicyHolderPayload,
} from "./sura.types";

const EDGE_WORKFLOW_START_URL =
  "https://edge.bskmt.com/workflows/sura-issuance/start";

export const DETERMINISTIC_ISSUANCE_REJECTION_KINDS = new Set([
  "business_error",
  "not_found",
  "rate_limited",
  "unauthorized",
  "not_configured",
]);

export function findSelectedTariff(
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

export function parseOptionalDate(raw?: string | null): Date | null {
  if (!raw) return null;
  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

export function isDuplicateKeyError(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: number }).code === 11000
  );
}

export function sanitizeIssuanceForMember(
  doc: SuraPolicyIssuanceDocument,
): Record<string, unknown> {
  const json = doc.toJSON() as unknown as Record<string, unknown>;
  delete json["internalNotes"];
  delete json["assignedGestorId"];
  return json;
}

export async function triggerEdgeIssuanceWorkflow(
  configService: ConfigService<EnvironmentConfig>,
  logger: Logger,
  issuanceId: string,
  userId: string,
): Promise<string | null> {
  const internalSecret = configService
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
      logger.warn(
        `Edge SuraIssuanceWorkflow start returned HTTP ${res.status}`,
      );
      return null;
    }
    const data = (await res.json()) as { workflowId?: string };
    return data.workflowId ?? null;
  } catch (err: unknown) {
    logger.warn(
      `Failed to start Edge SuraIssuanceWorkflow: ${sanitizeForLog(err instanceof Error ? err.message : String(err))}`,
    );
    return null;
  }
}

export function buildPrimaryInsuredFromKyc(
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

export function resolveHoldersForModality(params: {
  modality: "individual" | "convenio" | "colectiva";
  config: Awaited<ReturnType<SuraConfigService["getOrCreateConfig"]>>;
  suraConfigService: SuraConfigService;
  primaryInsured: SuraBasePartyPayload;
  identity: ReturnType<typeof extractVerifiedUserInsuranceIdentity>;
  dto: CreateSuraIssuanceDto;
}): SuraPolicyHolderPayload[] {
  if (params.modality === "colectiva") {
    const masterHolder =
      params.suraConfigService.getDecryptedCollectiveMasterHolder(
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

export function buildPendingIssuanceDocumentInput(params: {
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
}): Record<string, unknown> {
  const {
    userId,
    quote,
    selected,
    cleanPlate,
    numeroCotizacion,
    vehiclePayload,
    partiesPayload,
  } = params;
  return {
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
  };
}

export function mapDeterministicRejectionToException(upstream: {
  kind: string;
  message: string;
}): HttpException {
  if (upstream.kind === "business_error" || upstream.kind === "not_found") {
    return new BadRequestException(upstream.message);
  }
  if (upstream.kind === "rate_limited") {
    return new HttpException(upstream.message, HttpStatus.TOO_MANY_REQUESTS);
  }
  return new ServiceUnavailableException(upstream.message);
}
