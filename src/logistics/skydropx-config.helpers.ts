import { BadRequestException } from "@nestjs/common";
import type { BranchDocument } from "../inventory/schemas/branch.schema";
import type { SkydropxIntegrationConfigDocument } from "./schemas/skydropx-integration-config.schema";
import type { SkydropxHttpClient } from "./skydropx-http.client";
import type { UpdateSkydropxConfigDto } from "./dto/logistics.dto";

export { buildSkydropxDiagnosticsPayload } from "./skydropx-diagnostics.helpers";

export function serializeSuperadminConfig(
  config: SkydropxIntegrationConfigDocument,
): Record<string, unknown> {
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
    requirePickupOnly: config.requirePickupOnly !== false,
    preferredPrintingFormat: config.preferredPrintingFormat,
    enableProtectionByDefault: config.enableProtectionByDefault,
    notifyCustomerOnTrackingChange: config.notifyCustomerOnTrackingChange,
    updatedBy: config.updatedBy,
    updatedAt: config.updatedAt,
  };
}

export function applyScalarConfigFields(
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
      | "requirePickupOnly"
      | "enableProtectionByDefault"
      | "notifyCustomerOnTrackingChange"
    >
  > = [
    "enabled",
    "autoQuoteAtCheckout",
    "autoCreateOrderInSkydropx",
    "autoGenerateLabelOnPaid",
    "legendFreeShipping",
    "requirePickupOnly",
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
        dto.allowedCarriers.map((c) => c.trim().toLowerCase()).filter(Boolean),
      ),
    );
  }
}

export function applyOriginAndParcelFields(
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

export interface BranchOriginFields {
  postalCode: string;
  street1: string;
  areaLevel1: string;
  areaLevel2: string;
  phone: string;
  email: string;
  name: string;
  reference: string;
}

export function resolveBranchOriginFields(
  branch: BranchDocument,
  fallback: SkydropxIntegrationConfigDocument["defaultOriginAddress"],
): BranchOriginFields {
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

export async function ensureOriginTemplateForBranch(
  httpClient: SkydropxHttpClient,
  branch: BranchDocument,
  origin: BranchOriginFields,
): Promise<string> {
  const existing = branch.skydropxAddressTemplateId?.trim();
  if (existing) return existing;

  const created = await httpClient.createAddressTemplate({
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
