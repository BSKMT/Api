import {
  BadRequestException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from "@nestjs/common";
import { InjectModel } from "@nestjs/mongoose";
import { Model } from "mongoose";
import {
  AuditSeverity,
  SecurityAuditService,
} from "../common/audit/security-audit.service";
import { Branch, BranchDocument } from "../inventory/schemas/branch.schema";
import {
  SkydropxIntegrationConfig,
  SkydropxIntegrationConfigDocument,
} from "./schemas/skydropx-integration-config.schema";
import { Shipment, ShipmentDocument } from "./schemas/shipment.schema";
import { SkydropxHttpClient } from "./skydropx-http.client";
import type { SkydropxAuditContext } from "./skydropx.types";
import type { UpdateSkydropxConfigDto } from "./dto/logistics.dto";
import {
  applyOriginAndParcelFields,
  applyScalarConfigFields,
  buildSkydropxDiagnosticsPayload,
  ensureOriginTemplateForBranch,
  resolveBranchOriginFields,
  serializeSuperadminConfig,
} from "./skydropx-config.helpers";

const SINGLETON_KEY = "default";

@Injectable()
export class SkydropxConfigService {
  constructor(
    @InjectModel(SkydropxIntegrationConfig.name)
    private readonly configModel: Model<SkydropxIntegrationConfigDocument>,
    @InjectModel(Shipment.name)
    private readonly shipmentModel: Model<ShipmentDocument>,
    @InjectModel(Branch.name)
    private readonly branchModel: Model<BranchDocument>,
    private readonly httpClient: SkydropxHttpClient,
    private readonly securityAudit: SecurityAuditService,
  ) {}

  async getOrCreateConfig(): Promise<SkydropxIntegrationConfigDocument> {
    const existing = await this.configModel.findOne({
      configKey: SINGLETON_KEY,
    });
    if (existing) {
      return existing;
    }

    const envMode = this.httpClient.getEnvironment();
    const defaultBranch = await this.branchModel
      .findOne({ isDefault: true })
      .lean();

    return this.configModel.findOneAndUpdate(
      { configKey: SINGLETON_KEY },
      {
        $setOnInsert: {
          configKey: SINGLETON_KEY,
          enabled: false,
          environment: envMode,
          autoQuoteAtCheckout: true,
          autoCreateOrderInSkydropx: true,
          autoGenerateLabelOnPaid: false,
          freeShippingThresholdCop: null,
          legendFreeShipping: false,
          handlingFeeCop: 0,
          defaultOriginBranchId: defaultBranch
            ? String(defaultBranch._id)
            : null,
          allowedCarriers: [],
          requirePickupOnly: true,
          preferredPrintingFormat: "standard",
          enableProtectionByDefault: false,
          notifyCustomerOnTrackingChange: true,
        },
      },
      { upsert: true, returnDocument: "after" },
    );
  }

  async getPublicStatus(): Promise<{
    available: boolean;
    enabled: boolean;
    autoQuoteAtCheckout: boolean;
    requirePickupOnly: boolean;
    freeShippingThresholdCop: number | null;
    legendFreeShipping: boolean;
    environment: string;
    unavailableReason: string | null;
  }> {
    const config = await this.getOrCreateConfig();
    const creds = this.httpClient.getCredentialStatus();

    let unavailableReason: string | null = null;
    if (!creds.envEnabled || !creds.hasClientId || !creds.hasClientSecret) {
      unavailableReason =
        "La conexión con Skydropx está pendiente de activación de credenciales API en el servidor.";
    } else if (!config.enabled) {
      unavailableReason =
        "La cotización automática de envíos Skydropx está deshabilitada temporalmente por administración.";
    }

    return {
      available: unavailableReason === null,
      enabled: config.enabled,
      autoQuoteAtCheckout: config.autoQuoteAtCheckout,
      requirePickupOnly: config.requirePickupOnly !== false,
      freeShippingThresholdCop: config.freeShippingThresholdCop ?? null,
      legendFreeShipping: Boolean(config.legendFreeShipping),
      environment: config.environment,
      unavailableReason,
    };
  }

  async assertOperational(): Promise<SkydropxIntegrationConfigDocument> {
    const config = await this.getOrCreateConfig();
    if (!this.httpClient.isConfigured()) {
      throw new ServiceUnavailableException(
        "La integración con Skydropx no cuenta con credenciales API activas en el servidor.",
      );
    }
    if (!config.enabled) {
      throw new ServiceUnavailableException(
        "La integración con Skydropx se encuentra deshabilitada por configuración.",
      );
    }
    return config;
  }

  async getSuperadminConfig(): Promise<Record<string, unknown>> {
    const config = await this.getOrCreateConfig();
    return serializeSuperadminConfig(config);
  }

  async updateSuperadminConfig(
    dto: UpdateSkydropxConfigDto,
    actorId: string,
    auditCtx: SkydropxAuditContext,
  ): Promise<Record<string, unknown>> {
    const config = await this.getOrCreateConfig();
    applyScalarConfigFields(config, dto);

    if (dto.defaultOriginBranchId !== undefined) {
      if (dto.defaultOriginBranchId) {
        const exists = await this.branchModel.exists({
          _id: dto.defaultOriginBranchId,
        });
        if (!exists) {
          throw new BadRequestException(
            "La sucursal de origen seleccionada no existe.",
          );
        }
      }
      config.defaultOriginBranchId = dto.defaultOriginBranchId;
    }

    applyOriginAndParcelFields(config, dto);
    config.updatedBy = actorId;
    await config.save();

    await this.securityAudit.recordEvent({
      requestId: auditCtx.requestId,
      eventType: "SKYDROPX_CONFIG_UPDATED",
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
        autoQuoteAtCheckout: config.autoQuoteAtCheckout,
        autoCreateOrderInSkydropx: config.autoCreateOrderInSkydropx,
        autoGenerateLabelOnPaid: config.autoGenerateLabelOnPaid,
        requirePickupOnly: config.requirePickupOnly !== false,
        allowedCarriersCount: config.allowedCarriers.length,
      },
    });

    return this.getSuperadminConfig();
  }

  async getDiagnostics(): Promise<Record<string, unknown>> {
    const config = await this.getOrCreateConfig();
    return buildSkydropxDiagnosticsPayload({
      config,
      shipmentModel: this.shipmentModel,
      branchModel: this.branchModel,
      httpClient: this.httpClient,
    });
  }

  /**
   * Synchronizes a BSKMT Branch as a verified Skydropx origin address template (`from`)
   * and optionally submits carrier verification (e.g., for Inter Rapidísimo).
   */
  async syncOriginBranchTemplate(
    branchId: string,
    verifyCarriers: string[] | undefined,
    actorId: string,
    auditCtx: SkydropxAuditContext,
  ): Promise<Record<string, unknown>> {
    const config = await this.assertOperational();
    const branch = await this.branchModel.findById(branchId);
    if (!branch) {
      throw new NotFoundException("Sucursal no encontrada");
    }

    const origin = resolveBranchOriginFields(
      branch,
      config.defaultOriginAddress,
    );
    const templateId = await ensureOriginTemplateForBranch(
      this.httpClient,
      branch,
      origin,
    );

    let verificationResult: unknown = null;
    const cleanCarriers = (verifyCarriers ?? [])
      .map((c) => c.trim().toLowerCase())
      .filter(Boolean);
    if (cleanCarriers.length > 0) {
      const verRes = await this.httpClient.verifyAddressByCarriers(
        templateId,
        cleanCarriers,
      );
      if (verRes.ok) {
        verificationResult = verRes.data;
        branch.skydropxVerifiedCarriers = cleanCarriers.map((carrier) => ({
          carrier,
          status: "pending_to_send",
          checkedAt: new Date(),
        }));
        await branch.save();
      }
    }

    await this.securityAudit.recordEvent({
      requestId: auditCtx.requestId,
      eventType: "SKYDROPX_ORIGIN_SYNCED",
      severity: AuditSeverity.INFO,
      clientIp: auditCtx.clientIp,
      method: auditCtx.method,
      path: auditCtx.path,
      statusCode: 200,
      userId: actorId,
      userAgent: auditCtx.userAgent,
      details: {
        branchId,
        branchCode: branch.code,
        templateId,
        verifyCarriers: cleanCarriers,
      },
    });

    return {
      branchId: String(branch._id),
      branchCode: branch.code,
      skydropxAddressTemplateId: templateId,
      verificationQueued: cleanCarriers,
      verificationResult,
    };
  }
}
