import {
  BadRequestException,
  Injectable,
  ServiceUnavailableException,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { InjectModel } from "@nestjs/mongoose";
import { Model } from "mongoose";
import type { EnvironmentConfig } from "../config/config.interface";
import {
  decryptSensitiveField,
  encryptSensitiveField,
} from "../common/crypto/field-encryption.helper";
import {
  AuditSeverity,
  SecurityAuditService,
} from "../common/audit/security-audit.service";
import {
  SuraIntegrationConfig,
  SuraIntegrationConfigDocument,
} from "./schemas/sura-integration-config.schema";
import { SuraQuote, SuraQuoteDocument } from "./schemas/sura-quote.schema";
import {
  SuraPolicyIssuance,
  SuraPolicyIssuanceDocument,
} from "./schemas/sura-policy-issuance.schema";
import { SuraHttpClient } from "./sura-http.client";
import { validateAndMapHolders } from "./sura-mappers.helper";
import type { UpdateSuraConfigDto } from "./dto/update-sura-config.dto";
import type {
  SuraModality,
  SuraPolicyHolderPayload,
  SuraProducerPayload,
} from "./sura.types";

const SINGLETON_KEY = "default";

export interface SuraAuditContext {
  requestId: string;
  clientIp: string;
  userAgent?: string | null;
  path: string;
  method: string;
}

@Injectable()
export class SuraConfigService {
  constructor(
    @InjectModel(SuraIntegrationConfig.name)
    private readonly configModel: Model<SuraIntegrationConfigDocument>,
    @InjectModel(SuraQuote.name)
    private readonly quoteModel: Model<SuraQuoteDocument>,
    @InjectModel(SuraPolicyIssuance.name)
    private readonly issuanceModel: Model<SuraPolicyIssuanceDocument>,
    private readonly configService: ConfigService<EnvironmentConfig>,
    private readonly suraHttpClient: SuraHttpClient,
    private readonly securityAudit: SecurityAuditService,
  ) {}

  async getOrCreateConfig(): Promise<SuraIntegrationConfigDocument> {
    const existing = await this.configModel.findOne({
      configKey: SINGLETON_KEY,
    });
    if (existing) {
      return existing;
    }

    const envMode =
      this.configService.get<"lab" | "production">("SURA_ENV", {
        infer: true,
      }) ?? "lab";

    const created = await this.configModel.findOneAndUpdate(
      { configKey: SINGLETON_KEY },
      {
        $setOnInsert: {
          configKey: SINGLETON_KEY,
          enabled: false,
          environment: envMode,
          activeModality: "individual",
          allowedModalities: ["individual"],
          producer: {
            cdAsesor:
              this.configService
                .get<string>("SURA_ADVISOR_CODE", { infer: true })
                ?.trim() ?? "",
            cdOficina:
              this.configService
                .get<string>("SURA_OFFICE_CODE", { infer: true })
                ?.trim() ?? "",
            dni:
              this.configService
                .get<string>("SURA_ADVISOR_DNI", { infer: true })
                ?.trim() || null,
            cdOrganizacion:
              this.configService
                .get<string>("SURA_ORG_CODE", { infer: true })
                ?.trim() || null,
            cdCanal:
              this.configService
                .get<string>("SURA_CHANNEL_CODE", { infer: true })
                ?.trim() || null,
          },
          agreementPolicyNumber:
            this.configService
              .get<string>("SURA_AGREEMENT_POLICY_NUMBER", { infer: true })
              ?.trim() || null,
          collectiveMasterPolicyNumber:
            this.configService
              .get<string>("SURA_COLLECTIVE_POLICY_NUMBER", { infer: true })
              ?.trim() || null,
          quoteValidityDays: 15,
          maxQuotesPerUserPerDay: 10,
          suraAssistancePhone: "#888",
        },
      },
      { upsert: true, new: true },
    );

    return created;
  }

  async getPublicStatus(): Promise<{
    available: boolean;
    enabled: boolean;
    environment: "lab" | "production";
    activeModality: SuraModality;
    allowedModalities: SuraModality[];
    quoteValidityDays: number;
    suraAssistancePhone: string;
    unavailableReason: string | null;
  }> {
    const config = await this.getOrCreateConfig();
    const creds = this.suraHttpClient.getCredentialStatus();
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

  async assertOperationalForModality(
    requestedModality?: SuraModality,
  ): Promise<{
    config: SuraIntegrationConfigDocument;
    modality: SuraModality;
    producer: SuraProducerPayload;
    policyNumber: string | null;
  }> {
    const config = await this.getOrCreateConfig();
    const creds = this.suraHttpClient.getCredentialStatus();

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

  getDecryptedCollectiveMasterHolder(
    config: SuraIntegrationConfigDocument,
  ): SuraPolicyHolderPayload | null {
    if (!config.collectiveMasterHolderEncrypted) return null;
    const decrypted = decryptSensitiveField<SuraPolicyHolderPayload>(
      config.collectiveMasterHolderEncrypted,
    );
    if (
      !decrypted ||
      typeof decrypted !== "object" ||
      !decrypted.numeroIdentificacion
    ) {
      return null;
    }
    return decrypted;
  }

  async getSuperadminConfig(): Promise<Record<string, unknown>> {
    const config = await this.getOrCreateConfig();
    const masterHolder = this.getDecryptedCollectiveMasterHolder(config);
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

  async updateSuperadminConfig(
    dto: UpdateSuraConfigDto,
    actorId: string,
    auditCtx: SuraAuditContext,
  ): Promise<Record<string, unknown>> {
    const config = await this.getOrCreateConfig();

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
    await config.save();

    await this.securityAudit.recordEvent({
      requestId: auditCtx.requestId,
      eventType: "SURA_CONFIG_UPDATED",
      severity: AuditSeverity.INFO,
      clientIp: auditCtx.clientIp,
      method: auditCtx.method,
      path: auditCtx.path,
      statusCode: 200,
      userId: actorId,
      userAgent: auditCtx.userAgent,
      details: {
        enabled: config.enabled,
        environment: config.environment,
        activeModality: config.activeModality,
        allowedModalities: config.allowedModalities,
        hasProducer: Boolean(
          config.producer.cdAsesor && config.producer.cdOficina,
        ),
        hasAgreementPolicy: Boolean(config.agreementPolicyNumber),
        hasCollectivePolicy: Boolean(config.collectiveMasterPolicyNumber),
      },
    });

    return this.getSuperadminConfig();
  }

  async getDiagnostics(): Promise<Record<string, unknown>> {
    const [config, totalQuotes, totalIssuances, issuedCount, impedimentsCount] =
      await Promise.all([
        this.getOrCreateConfig(),
        this.quoteModel.countDocuments(),
        this.issuanceModel.countDocuments(),
        this.issuanceModel.countDocuments({ status: "issued" }),
        this.issuanceModel.countDocuments({ status: "impediments" }),
      ]);

    const creds = this.suraHttpClient.getCredentialStatus();
    const producerReady = Boolean(
      config.producer?.cdAsesor?.trim() && config.producer?.cdOficina?.trim(),
    );

    return {
      envEnabled: creds.envEnabled,
      configEnabled: config.enabled,
      ready:
        creds.envEnabled &&
        creds.hasQuoteApiKey &&
        config.enabled &&
        producerReady,
      hasQuoteApiKey: creds.hasQuoteApiKey,
      hasIssueApiKey: creds.hasIssueApiKey,
      envMode: creds.envMode,
      configEnvironment: config.environment,
      quoteHost: creds.quoteHost,
      issueHost: creds.issueHost,
      producerReady,
      activeModality: config.activeModality,
      allowedModalities: config.allowedModalities,
      stats: {
        totalQuotes,
        totalIssuances,
        issuedCount,
        impedimentsCount,
      },
    };
  }
}
