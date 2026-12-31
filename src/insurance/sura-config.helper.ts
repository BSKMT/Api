import {
  BadRequestException,
  ServiceUnavailableException,
} from "@nestjs/common";
import type { ConfigService } from "@nestjs/config";
import type { EnvironmentConfig } from "../config/config.interface";
import { encryptSensitiveField } from "../common/crypto/field-encryption.helper";
import type { SuraIntegrationConfigDocument } from "./schemas/sura-integration-config.schema";
import type { SuraHttpClient } from "./sura-http.client";
import { validateAndMapHolders } from "./sura-mappers.helper";
import type { UpdateSuraConfigDto } from "./dto/update-sura-config.dto";
import type {
  SuraModality,
  SuraPolicyHolderPayload,
  SuraProducerPayload,
} from "./sura.types";

export interface SuraAuditContext {
  requestId: string;
  clientIp: string;
  userAgent?: string | null;
  path: string;
  method: string;
}

export type SuraCredentialStatus = ReturnType<
  SuraHttpClient["getCredentialStatus"]
>;

export function buildDefaultSuraConfigInsert(
  singletonKey: string,
  configService: ConfigService<EnvironmentConfig>,
): Record<string, unknown> {
  const envMode =
    configService.get<"lab" | "production">("SURA_ENV", { infer: true }) ??
    "lab";

  return {
    configKey: singletonKey,
    enabled: false,
    environment: envMode,
    activeModality: "individual",
    allowedModalities: ["individual"],
    producer: {
      cdAsesor:
        configService
          .get<string>("SURA_ADVISOR_CODE", { infer: true })
          ?.trim() ?? "",
      cdOficina:
        configService
          .get<string>("SURA_OFFICE_CODE", { infer: true })
          ?.trim() ?? "",
      dni:
        configService
          .get<string>("SURA_ADVISOR_DNI", { infer: true })
          ?.trim() || null,
      cdOrganizacion:
        configService.get<string>("SURA_ORG_CODE", { infer: true })?.trim() ||
        null,
      cdCanal:
        configService
          .get<string>("SURA_CHANNEL_CODE", { infer: true })
          ?.trim() || null,
    },
    agreementPolicyNumber:
      configService
        .get<string>("SURA_AGREEMENT_POLICY_NUMBER", { infer: true })
        ?.trim() || null,
    collectiveMasterPolicyNumber:
      configService
        .get<string>("SURA_COLLECTIVE_POLICY_NUMBER", { infer: true })
        ?.trim() || null,
    quoteValidityDays: 15,
    maxQuotesPerUserPerDay: 10,
    suraAssistancePhone: "#888",
  };
}

export function formatSuraPublicStatus(
  config: SuraIntegrationConfigDocument,
  creds: SuraCredentialStatus,
): {
  available: boolean;
  enabled: boolean;
  environment: "lab" | "production";
  activeModality: SuraModality;
  allowedModalities: SuraModality[];
  quoteValidityDays: number;
  suraAssistancePhone: string;
  unavailableReason: string | null;
} {
  const hasProducer = Boolean(
    config.producer?.cdAsesor?.trim() && config.producer?.cdOficina?.trim(),
  );

  let unavailableReason: string | null = null;
  if (!creds.envEnabled || !creds.hasQuoteApiKey) {
    unavailableReason =
      "La conexión segura con SURA está pendiente de activación de credenciales en el servidor.";
  } else if (!config.enabled) {
    unavailableReason =
      "El servicio de cotización SURA se encuentra temporalmente deshabilitado por administración.";
  } else if (!hasProducer) {
    unavailableReason =
      "Faltan los códigos comerciales de asesor y oficina SURA configurados por Superadmin.";
  }

  return {
    available: unavailableReason === null,
    enabled: config.enabled,
    environment: config.environment,
    activeModality: config.activeModality,
    allowedModalities: config.allowedModalities,
    quoteValidityDays: config.quoteValidityDays,
    suraAssistancePhone: config.suraAssistancePhone || "#888",
    unavailableReason,
  };
}

export function validateOperationalSuraConfig(
  config: SuraIntegrationConfigDocument,
  creds: SuraCredentialStatus,
  requestedModality?: SuraModality,
): {
  config: SuraIntegrationConfigDocument;
  modality: SuraModality;
  producer: SuraProducerPayload;
  policyNumber: string | null;
} {
  if (!creds.envEnabled || !creds.hasQuoteApiKey) {
    throw new ServiceUnavailableException(
      "La integración con Seguros SURA no cuenta con credenciales activas en este ambiente.",
    );
  }
  if (!config.enabled) {
    throw new ServiceUnavailableException(
      "La integración con Seguros SURA está deshabilitada temporalmente por configuración.",
    );
  }

  const cdAsesor = config.producer?.cdAsesor?.trim() ?? "";
  const cdOficina = config.producer?.cdOficina?.trim() ?? "";
  if (!cdAsesor || !cdOficina) {
    throw new ServiceUnavailableException(
      "Falta configurar el código de asesor (cdAsesor) y oficina (cdOficina) de SURA en Superadmin.",
    );
  }

  const modality = requestedModality ?? config.activeModality;
  if (!config.allowedModalities.includes(modality)) {
    throw new BadRequestException(
      `La modalidad de cotización "${modality}" no está habilitada actualmente.`,
    );
  }

  let policyNumber: string | null = null;
  if (modality === "convenio") {
    policyNumber = config.agreementPolicyNumber?.trim() || null;
    if (!policyNumber || policyNumber.length < 12) {
      throw new ServiceUnavailableException(
        "Falta configurar el número de póliza de convenio SURA (mínimo 12 dígitos).",
      );
    }
  } else if (modality === "colectiva") {
    policyNumber = config.collectiveMasterPolicyNumber?.trim() || null;
    if (!policyNumber || policyNumber.length < 12) {
      throw new ServiceUnavailableException(
        "Falta configurar el número de póliza master colectiva SURA (mínimo 12 dígitos).",
      );
    }
  }

  const producer: SuraProducerPayload = {
    cdAsesor,
    cdOficina,
    cdOrganizacion: config.producer?.cdOrganizacion?.trim() || null,
    cdCanal: config.producer?.cdCanal?.trim() || null,
    dni: config.producer?.dni?.trim() || null,
  };

  return { config, modality, producer, policyNumber };
}

export function formatSuperadminSuraConfig(
  config: SuraIntegrationConfigDocument,
  masterHolder: SuraPolicyHolderPayload | null,
): Record<string, unknown> {
  return {
    enabled: config.enabled,
    environment: config.environment,
    activeModality: config.activeModality,
    allowedModalities: config.allowedModalities,
    producer: {
      cdAsesor: config.producer?.cdAsesor ?? "",
      cdOficina: config.producer?.cdOficina ?? "",
      dni: config.producer?.dni ?? null,
      cdOrganizacion: config.producer?.cdOrganizacion ?? null,
      cdCanal: config.producer?.cdCanal ?? null,
    },
    agreementPolicyNumber: config.agreementPolicyNumber ?? null,
    collectiveMasterPolicyNumber: config.collectiveMasterPolicyNumber ?? null,
    hasCollectiveMasterHolder: Boolean(masterHolder),
    collectiveMasterHolderSummary: masterHolder
      ? {
          tipoIdentificacion: masterHolder.tipoIdentificacion,
          nombreComercial:
            masterHolder.nombreComercial ||
            masterHolder.nombre ||
            `${masterHolder.primerNombre ?? ""} ${masterHolder.primerApellido ?? ""}`.trim(),
        }
      : null,
    quoteValidityDays: config.quoteValidityDays,
    maxQuotesPerUserPerDay: config.maxQuotesPerUserPerDay,
    suraAssistancePhone: config.suraAssistancePhone,
    updatedBy: config.updatedBy,
    updatedAt: config.updatedAt,
  };
}

export function applySuraConfigUpdates(
  config: SuraIntegrationConfigDocument,
  dto: UpdateSuraConfigDto,
  actorId: string,
): void {
  const nextAllowed = dto.allowedModalities
    ? Array.from(new Set(dto.allowedModalities))
    : config.allowedModalities;
  const nextActive = dto.activeModality ?? config.activeModality;
  if (!nextAllowed.includes(nextActive)) {
    nextAllowed.push(nextActive);
  }

  if (dto.enabled !== undefined) config.enabled = dto.enabled;
  if (dto.environment !== undefined) config.environment = dto.environment;
  config.activeModality = nextActive;
  config.allowedModalities = nextAllowed;

  if (dto.producer) {
    config.producer = {
      cdAsesor: dto.producer.cdAsesor.trim(),
      cdOficina: dto.producer.cdOficina.trim(),
      dni: dto.producer.dni?.trim() || null,
      cdOrganizacion: dto.producer.cdOrganizacion?.trim() || null,
      cdCanal: dto.producer.cdCanal?.trim() || null,
    };
  }

  if (dto.agreementPolicyNumber !== undefined) {
    config.agreementPolicyNumber = dto.agreementPolicyNumber?.trim() || null;
  }
  if (dto.collectiveMasterPolicyNumber !== undefined) {
    config.collectiveMasterPolicyNumber =
      dto.collectiveMasterPolicyNumber?.trim() || null;
  }
  if (dto.collectiveMasterHolder !== undefined) {
    if (dto.collectiveMasterHolder === null) {
      config.collectiveMasterHolderEncrypted = null;
    } else {
      const [mapped] = validateAndMapHolders([
        { ...dto.collectiveMasterHolder, esTomadorPrincipal: true },
      ]);
      config.collectiveMasterHolderEncrypted =
        encryptSensitiveField(mapped) ?? null;
    }
  }
  if (dto.quoteValidityDays !== undefined) {
    config.quoteValidityDays = dto.quoteValidityDays;
  }
  if (dto.maxQuotesPerUserPerDay !== undefined) {
    config.maxQuotesPerUserPerDay = dto.maxQuotesPerUserPerDay;
  }
  if (dto.suraAssistancePhone !== undefined) {
    config.suraAssistancePhone = dto.suraAssistancePhone.trim() || "#888";
  }
  config.updatedBy = actorId;
}
