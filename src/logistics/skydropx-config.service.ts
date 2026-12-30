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
import { ShipmentStatus, type SkydropxAuditContext } from "./skydropx.types";
import type { UpdateSkydropxConfigDto } from "./dto/logistics.dto";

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
          preferredPrintingFormat: "standard",
          enableProtectionByDefault: false,
          notifyCustomerOnTrackingChange: true,
        },
      },
      { upsert: true, new: true },
    );
  }

  async getPublicStatus(): Promise<{
    available: boolean;
    enabled: boolean;
    autoQuoteAtCheckout: boolean;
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
    return {
      enabled: config.enabled,
      environment: config.environment,
      autoQuoteAtCheckout: config.autoQuoteAtCheckout,
      autoCreateOrderInSkydropx: config.autoCreateOrderInSkydropx,
      autoGenerateLabelOnPaid: config.autoGenerateLabelOnPaid,
      freeShippingThresholdCop: config.freeShippingThresholdCop,
      legendFreeShipping: config.legendFreeShipping,
      handlingFeeCop: config.handlingFeeCop,
      defaultOriginBranchId: config.defaultOriginBranchId,
      defaultOriginAddress: config.defaultOriginAddress,
      defaultParcel: config.defaultParcel,
      allowedCarriers: config.allowedCarriers,
      preferredPrintingFormat: config.preferredPrintingFormat,
      enableProtectionByDefault: config.enableProtectionByDefault,
      notifyCustomerOnTrackingChange: config.notifyCustomerOnTrackingChange,
      updatedBy: config.updatedBy,
      updatedAt: config.updatedAt,
    };
  }

  private applyScalarConfigFields(
    config: SkydropxIntegrationConfigDocument,
    dto: UpdateSkydropxConfigDto,
  ): void {
    const directBooleans: Array<
      keyof Pick<
        UpdateSkydropxConfigDto,
        | "enabled"
        | "autoQuoteAtCheckout"
        | "autoCreateOrderInSkydropx"
        | "autoGenerateLabelOnPaid"
        | "legendFreeShipping"
        | "enableProtectionByDefault"
        | "notifyCustomerOnTrackingChange"
      >
    > = [
      "enabled",
      "autoQuoteAtCheckout",
      "autoCreateOrderInSkydropx",
      "autoGenerateLabelOnPaid",
      "legendFreeShipping",
      "enableProtectionByDefault",
      "notifyCustomerOnTrackingChange",
    ];
    for (const key of directBooleans) {
      const val = dto[key];
      if (val !== undefined) config[key] = val;
    }
    if (dto.environment !== undefined) config.environment = dto.environment;
    if (dto.freeShippingThresholdCop !== undefined) {
      config.freeShippingThresholdCop = dto.freeShippingThresholdCop;
    }
    if (dto.handlingFeeCop !== undefined) {
      config.handlingFeeCop = Math.round(dto.handlingFeeCop);
    }
    if (dto.preferredPrintingFormat !== undefined) {
      config.preferredPrintingFormat = dto.preferredPrintingFormat;
    }
    if (dto.allowedCarriers !== undefined) {
      config.allowedCarriers = Array.from(
        new Set(
          dto.allowedCarriers
            .map((c) => c.trim().toLowerCase())
            .filter(Boolean),
        ),
      );
    }
  }

  private applyOriginAndParcelFields(
    config: SkydropxIntegrationConfigDocument,
    dto: UpdateSkydropxConfigDto,
  ): void {
    if (dto.defaultOriginAddress) {
      const addr = dto.defaultOriginAddress;
      config.defaultOriginAddress = {
        name: addr.name.trim(),
        company: addr.company.trim(),
        street1: addr.street1.trim(),
        areaLevel1: addr.areaLevel1.trim(),
        areaLevel2: addr.areaLevel2.trim(),
        postalCode: addr.postalCode.replace(/\D/g, ""),
        countryCode: (addr.countryCode ?? "CO").toUpperCase(),
        phone: addr.phone.trim(),
        email: addr.email.trim().toLowerCase(),
        reference: addr.reference.trim().slice(0, 30),
        skydropxAddressTemplateId:
          addr.skydropxAddressTemplateId?.trim() ||
          config.defaultOriginAddress?.skydropxAddressTemplateId ||
          null,
      };
    }
    if (dto.defaultParcel) {
      const p = dto.defaultParcel;
      config.defaultParcel = {
        weightKg: p.weightKg,
        lengthCm: p.lengthCm,
        widthCm: p.widthCm,
        heightCm: p.heightCm,
        packageType:
          p.packageType?.trim() || config.defaultParcel?.packageType || "4G",
        consignmentNote:
          p.consignmentNote?.trim() ||
          config.defaultParcel?.consignmentNote ||
          "53101800",
        packageContent:
          p.packageContent?.trim() ||
          config.defaultParcel?.packageContent ||
          "Indumentaria y accesorios BSK Motorcycle Team",
      };
    }
  }

  async updateSuperadminConfig(
    dto: UpdateSkydropxConfigDto,
    actorId: string,
    auditCtx: SkydropxAuditContext,
  ): Promise<Record<string, unknown>> {
    const config = await this.getOrCreateConfig();
    this.applyScalarConfigFields(config, dto);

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

    this.applyOriginAndParcelFields(config, dto);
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
        allowedCarriersCount: config.allowedCarriers.length,
      },
    });

    return this.getSuperadminConfig();
  }

  async getDiagnostics(): Promise<Record<string, unknown>> {
    const [
      config,
      totalShipments,
      inTransitCount,
      deliveredCount,
      exceptionCount,
      branches,
    ] = await Promise.all([
      this.getOrCreateConfig(),
      this.shipmentModel.countDocuments(),
      this.shipmentModel.countDocuments({
        status: {
          $in: [
            ShipmentStatus.LABEL_READY,
            ShipmentStatus.PICKUP_SCHEDULED,
            ShipmentStatus.PICKED_UP,
            ShipmentStatus.IN_TRANSIT,
            ShipmentStatus.OUT_FOR_DELIVERY,
          ],
        },
      }),
      this.shipmentModel.countDocuments({ status: ShipmentStatus.DELIVERED }),
      this.shipmentModel.countDocuments({
        status: { $in: [ShipmentStatus.EXCEPTION, ShipmentStatus.ERROR] },
      }),
      this.branchModel
        .find()
        .select(
          "code name address city department postalCode skydropxAddressTemplateId isDefault",
        )
        .lean(),
    ]);

    const creds = this.httpClient.getCredentialStatus();
    let liveWallet: { balance: number; currency: string } | null = null;
    let activeCarriers: string[] = [];
    let upstreamConnected = false;
    let upstreamError: string | null = null;

    if (this.httpClient.isConfigured()) {
      const [creditsRes, carriersRes] = await Promise.all([
        this.httpClient.getCredits(),
        this.httpClient.listCarrierServices(),
      ]);
      if (creditsRes.ok && creditsRes.data?.data) {
        upstreamConnected = true;
        liveWallet = {
          balance: Number(creditsRes.data.data.balance ?? 0),
          currency: creditsRes.data.data.currency ?? "COP",
        };
      } else if (!creditsRes.ok) {
        upstreamError = creditsRes.message;
      }

      if (carriersRes.ok && Array.isArray(carriersRes.data?.data)) {
        upstreamConnected = true;
        activeCarriers = Array.from(
          new Set(
            carriersRes.data.data
              .map((row) =>
                typeof row.carrier_name === "string" ? row.carrier_name : "",
              )
              .filter(Boolean),
          ),
        );
      }
    }

    return {
      envEnabled: creds.envEnabled,
      configEnabled: config.enabled,
      ready:
        creds.envEnabled &&
        creds.hasClientId &&
        creds.hasClientSecret &&
        config.enabled,
      hasClientId: creds.hasClientId,
      hasClientSecret: creds.hasClientSecret,
      hasWebhookSecret: creds.hasWebhookSecret,
      envMode: creds.envMode,
      configEnvironment: config.environment,
      apiHost: creds.apiHost,
      upstreamConnected,
      upstreamError,
      liveWallet,
      activeCarriers,
      webhookEndpointUrl:
        "https://api.bskmt.com/api/logistics/skydropx/webhook",
      edgeWebhookEndpointUrl: "https://edge.bskmt.com/webhook/skydropx",
      branches: branches.map((b) => ({
        id: String(b._id),
        code: b.code,
        name: b.name,
        isDefault: Boolean(b.isDefault),
        postalCode: b.postalCode ?? null,
        city: b.city ?? null,
        department: b.department ?? null,
        hasOriginTemplate: Boolean(b.skydropxAddressTemplateId),
        skydropxAddressTemplateId: b.skydropxAddressTemplateId ?? null,
      })),
      stats: {
        totalShipments,
        inTransitCount,
        deliveredCount,
        exceptionCount,
      },
    };
  }

  private resolveBranchOriginFields(
    branch: BranchDocument,
    fallback: SkydropxIntegrationConfigDocument["defaultOriginAddress"],
  ) {
    const postalCode = (branch.postalCode || fallback.postalCode || "").replace(
      /\D/g,
      "",
    );
    const street1 = (branch.address || fallback.street1 || "").trim();
    const areaLevel1 = (
      branch.department ||
      fallback.areaLevel1 ||
      "BOGOTÁ D.C."
    ).trim();
    const areaLevel2 = (
      branch.city ||
      fallback.areaLevel2 ||
      "BOGOTÁ D.C."
    ).trim();
    const phone = (branch.phone || fallback.phone || "").trim();
    const email = (branch.email || fallback.email || "").trim();
    const name = (
      branch.contactName ||
      branch.managerName ||
      fallback.name ||
      "BSK Motorcycle Team"
    ).trim();
    const reference = (
      branch.addressReference ||
      fallback.reference ||
      "Sede BSKMT"
    )
      .trim()
      .slice(0, 30);

    if (!postalCode || !street1 || !phone || !email) {
      throw new BadRequestException(
        "La sucursal debe tener dirección, código postal, teléfono y correo antes de sincronizar en Skydropx.",
      );
    }

    return {
      postalCode,
      street1,
      areaLevel1,
      areaLevel2,
      phone,
      email,
      name,
      reference,
    };
  }

  private async ensureOriginTemplateForBranch(
    branch: BranchDocument,
    origin: ReturnType<SkydropxConfigService["resolveBranchOriginFields"]>,
  ): Promise<string> {
    const existing = branch.skydropxAddressTemplateId?.trim();
    if (existing) return existing;

    const created = await this.httpClient.createAddressTemplate({
      address_template: {
        alias: `BSKMT ${branch.code} - ${branch.name}`.slice(0, 50),
        type: "from",
        name: origin.name.slice(0, 30),
        company: "BSK Motorcycle Team",
        street1: origin.street1.slice(0, 45),
        area_level1: origin.areaLevel1,
        area_level2: origin.areaLevel2,
        postal_code: origin.postalCode,
        country_code: branch.countryCode || "CO",
        phone: origin.phone,
        email: origin.email,
        reference: origin.reference,
      },
    });
    if (!created.ok) {
      throw new BadRequestException(created.message);
    }
    const createdId = created.data?.data?.id;
    if (!createdId) {
      throw new BadRequestException(
        "Skydropx no retornó un ID de plantilla de dirección.",
      );
    }

    const templateId = String(createdId);
    branch.skydropxAddressTemplateId = templateId;
    branch.postalCode ||= origin.postalCode;
    branch.city ||= origin.areaLevel2;
    branch.department ||= origin.areaLevel1;
    await branch.save();
    return templateId;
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

    const origin = this.resolveBranchOriginFields(
      branch,
      config.defaultOriginAddress,
    );
    const templateId = await this.ensureOriginTemplateForBranch(branch, origin);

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
