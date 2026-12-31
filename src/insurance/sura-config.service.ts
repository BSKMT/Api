import { Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { InjectModel } from "@nestjs/mongoose";
import { Model } from "mongoose";
import type { EnvironmentConfig } from "../config/config.interface";
import { decryptSensitiveField } from "../common/crypto/field-encryption.helper";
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
import {
  applySuraConfigUpdates,
  buildDefaultSuraConfigInsert,
  formatSuperadminSuraConfig,
  formatSuraPublicStatus,
  validateOperationalSuraConfig,
  type SuraAuditContext,
} from "./sura-config.helper";
import type { UpdateSuraConfigDto } from "./dto/update-sura-config.dto";
import type {
  SuraModality,
  SuraPolicyHolderPayload,
  SuraProducerPayload,
} from "./sura.types";

export type { SuraAuditContext };

const SINGLETON_KEY = "default";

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

    return this.configModel.findOneAndUpdate(
      { configKey: SINGLETON_KEY },
      {
        $setOnInsert: buildDefaultSuraConfigInsert(
          SINGLETON_KEY,
          this.configService,
        ),
      },
      { upsert: true, new: true },
    );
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
    return formatSuraPublicStatus(config, creds);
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
    return validateOperationalSuraConfig(config, creds, requestedModality);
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
    return formatSuperadminSuraConfig(config, masterHolder);
  }

  async updateSuperadminConfig(
    dto: UpdateSuraConfigDto,
    actorId: string,
    auditCtx: SuraAuditContext,
  ): Promise<Record<string, unknown>> {
    const config = await this.getOrCreateConfig();
    applySuraConfigUpdates(config, dto, actorId);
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
