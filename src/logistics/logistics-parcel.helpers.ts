import { randomInt } from "node:crypto";
import type { Request } from "express";
import type { BranchDocument } from "../inventory/schemas/branch.schema";
import type {
  SkydropxIntegrationConfig,
  SkydropxIntegrationConfigDocument,
} from "./schemas/skydropx-integration-config.schema";
import {
  type QuotedRateView,
  type ShipmentOriginSnapshot,
  type ShipmentParcelSnapshot,
  type ShipmentRecipientSummary,
  type SkydropxAuditContext,
  type SkydropxRawRate,
  type StructuredShippingAddress,
} from "./skydropx.types";

function extractSingleHeader(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (Array.isArray(value) && typeof value[0] === "string") {
    return value[0];
  }
  return null;
}

function resolvePositiveDimension(
  value: number | undefined,
  fallback: number,
): number {
  return typeof value === "number" && value > 0 ? value : fallback;
}

export function generateShipmentCode(): string {
  const ts = Date.now().toString(36).toUpperCase();
  const rand = randomInt(0x1000, 0xffff).toString(16).toUpperCase();
  return `SHP-${ts}-${rand}`;
}

export function extractLogisticsAuditContext(
  req: Request,
): SkydropxAuditContext {
  const reqIdHeader = extractSingleHeader(req.headers["x-request-id"]);
  const requestId = reqIdHeader?.trim() || `log-${Date.now()}`;
  const userAgent = extractSingleHeader(req.headers["user-agent"]);
  return {
    requestId,
    clientIp: req.ip || "unknown",
    userAgent,
    path: req.originalUrl || req.url || "/api/logistics",
    method: req.method || "POST",
  };
}

export function maskRecipientName(fullName: string): string {
  const parts = fullName.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "Destinatario BSK";
  if (parts.length === 1) {
    return parts[0].length > 2 ? `${parts[0].slice(0, 2)}***` : `${parts[0]}*`;
  }
  const first = parts[0];
  const lastInitial = (parts.at(-1) ?? "").charAt(0).toUpperCase();
  return `${first} ${lastInitial}.`;
}

export function buildRecipientSummary(
  addr: StructuredShippingAddress,
): ShipmentRecipientSummary {
  return {
    maskedName: maskRecipientName(addr.name),
    city: addr.areaLevel2.trim(),
    department: addr.areaLevel1.trim(),
    postalCode: addr.postalCode.replace(/\D/g, ""),
    countryCode: (addr.countryCode || "CO").toUpperCase(),
  };
}

export function resolveOriginAddressForBranch(
  branch: BranchDocument | null,
  config: SkydropxIntegrationConfigDocument,
): {
  address: StructuredShippingAddress;
  snapshot: ShipmentOriginSnapshot;
} {
  const def = config.defaultOriginAddress;
  const postalCode = (branch?.postalCode || def.postalCode || "110431").replace(
    /\D/g,
    "",
  );
  const street1 = (
    branch?.address ||
    def.street1 ||
    "Cra 5 A No 36 A Sur 28"
  ).trim();
  const areaLevel1 = (
    branch?.department ||
    def.areaLevel1 ||
    "BOGOTÁ D.C."
  ).trim();
  const areaLevel2 = (branch?.city || def.areaLevel2 || "BOGOTÁ D.C.").trim();
  const countryCode = (branch?.countryCode || def.countryCode || "CO")
    .trim()
    .toUpperCase();
  const phone = (branch?.phone || def.phone || "3169588444").trim();
  const email = (branch?.email || def.email || "contacto@bskmt.com")
    .trim()
    .toLowerCase();
  const name = (
    branch?.contactName ||
    branch?.managerName ||
    def.name ||
    "BSK Motorcycle Team"
  )
    .trim()
    .slice(0, 30);
  const reference = (
    branch?.addressReference ||
    def.reference ||
    "Sede Central BSKMT"
  )
    .trim()
    .slice(0, 30);
  const templateId =
    branch?.skydropxAddressTemplateId?.trim() ||
    def.skydropxAddressTemplateId?.trim() ||
    null;

  const address: StructuredShippingAddress = {
    name,
    company: def.company || "BSK Motorcycle Team",
    street1: street1.slice(0, 45),
    areaLevel1,
    areaLevel2,
    postalCode,
    countryCode,
    phone,
    email,
    reference,
    skydropxAddressTemplateId: templateId,
  };

  const snapshot: ShipmentOriginSnapshot = {
    branchId: branch ? String(branch._id) : null,
    branchCode: branch?.code ?? null,
    branchName: branch?.name ?? "Sede Central BSKMT",
    street1: address.street1,
    city: address.areaLevel2,
    department: address.areaLevel1,
    postalCode: address.postalCode,
    countryCode: address.countryCode,
    skydropxAddressTemplateId: templateId,
  };

  return { address, snapshot };
}

export interface ProductShippingDimensions {
  name: string;
  weightKg?: number;
  lengthCm?: number;
  widthCm?: number;
  heightCm?: number;
  freeShipping?: boolean;
  packageType?: string | null;
  consignmentNote?: string | null;
}

export function computeParcelFromProducts(
  items: Array<{ product: ProductShippingDimensions; quantity: number }>,
  config: Pick<SkydropxIntegrationConfig, "defaultParcel">,
  itemsMonetaryValue: number,
): {
  parcel: ShipmentParcelSnapshot;
  allFreeShipping: boolean;
} {
  const def = config.defaultParcel;
  let totalWeight = 0;
  let maxLength = 0;
  let maxWidth = 0;
  let totalHeight = 0;
  let totalUnits = 0;
  let allFreeShipping = items.length > 0;
  let primaryPackageType: string | null = null;
  let primaryConsignmentNote: string | null = null;
  const contentParts: string[] = [];

  for (const { product, quantity } of items) {
    const qty = Math.max(1, Math.trunc(quantity));
    totalUnits += qty;
    totalWeight +=
      resolvePositiveDimension(product.weightKg, def.weightKg) * qty;
    maxLength = Math.max(
      maxLength,
      resolvePositiveDimension(product.lengthCm, def.lengthCm),
    );
    maxWidth = Math.max(
      maxWidth,
      resolvePositiveDimension(product.widthCm, def.widthCm),
    );
    totalHeight +=
      resolvePositiveDimension(product.heightCm, def.heightCm) * qty;
    allFreeShipping = allFreeShipping && Boolean(product.freeShipping);
    primaryPackageType ??= product.packageType ?? null;
    primaryConsignmentNote ??= product.consignmentNote ?? null;
    if (contentParts.length < 3) contentParts.push(product.name);
  }

  const cappedHeight = Math.min(120, Math.max(5, Math.round(totalHeight)));

  return {
    allFreeShipping,
    parcel: {
      weightKg: Number(Math.max(0.2, Math.min(150, totalWeight)).toFixed(2)),
      lengthCm: Math.min(
        150,
        Math.max(10, Math.round(maxLength || def.lengthCm)),
      ),
      widthCm: Math.min(150, Math.max(10, Math.round(maxWidth || def.widthCm))),
      heightCm: cappedHeight,
      declaredAmount: Math.max(10_000, Math.round(itemsMonetaryValue)),
      packageType: primaryPackageType || def.packageType || "4G",
      consignmentNote:
        primaryConsignmentNote || def.consignmentNote || "53101800",
      packageContent:
        contentParts.join(", ").slice(0, 120) ||
        def.packageContent ||
        "Indumentaria BSK Motorcycle Team",
      itemsCount: Math.max(1, totalUnits),
    },
  };
}

function mapSingleSkydropxRate(
  r: SkydropxRawRate,
  allowedSet: Set<string>,
  options: {
    handlingFeeCop: number;
    freeShippingApplied: boolean;
    hasOriginTemplate: boolean;
  },
): QuotedRateView | null {
  if (!r.id || !r.provider_name) return null;
  const carrierKey = r.provider_name.toLowerCase().trim();
  if (allowedSet.size > 0 && !allowedSet.has(carrierKey)) return null;

  const totalNum = Number(r.total ?? r.amount ?? Number.NaN);
  if (!Number.isFinite(totalNum) || totalNum <= 0) return null;

  const requiresOriginVer = Boolean(r.requires_origin_verification);
  const purchasable =
    r.success === true &&
    r.mcp_purchasable !== false &&
    (!requiresOriginVer || options.hasOriginTemplate);
  if (!purchasable) return null;

  const basePrice = Math.ceil(totalNum);
  const finalPriceCop = options.freeShippingApplied
    ? 0
    : Math.ceil(basePrice + Math.max(0, options.handlingFeeCop));
  const protectionVal = Number(r.protection_value_total ?? 0);
  const totalWithProt = Number(r.total_value_with_protection ?? basePrice);

  return {
    rateId: r.id,
    carrierName: carrierKey,
    carrierDisplayName: r.provider_display_name || r.provider_name,
    serviceName:
      r.provider_service_name || r.provider_service_code || "Standard",
    serviceCode: r.provider_service_code || "standard",
    currency: r.currency_code || "COP",
    basePrice,
    finalPriceCop,
    days: typeof r.days === "number" && r.days >= 0 ? r.days : null,
    pickup: Boolean(r.pickup),
    pickupAutomatic: Boolean(r.pickup_automatic),
    officeDelivery: Boolean(r.office_delivery),
    officeDeliveryOnly: Boolean(r.office_delivery_only),
    requiresOriginVerification: requiresOriginVer,
    purchasable: true,
    protectionValueTotal: Number.isFinite(protectionVal)
      ? Math.ceil(protectionVal)
      : 0,
    totalWithProtection: Number.isFinite(totalWithProt)
      ? Math.ceil(totalWithProt)
      : basePrice,
  };
}

function flagCheapestAndFastest(mapped: QuotedRateView[]): void {
  if (mapped.length === 0) return;
  mapped[0].isCheapest = true;
  let fastest: QuotedRateView | null = null;
  for (const curr of mapped) {
    if (curr.days === null) continue;
    if (!fastest || (fastest.days !== null && curr.days < fastest.days)) {
      fastest = curr;
    }
  }
  if (fastest) {
    fastest.isFastest = true;
  }
}

export function mapAndRankSkydropxRates(
  rawRates: SkydropxRawRate[],
  options: {
    allowedCarriers: string[];
    handlingFeeCop: number;
    freeShippingApplied: boolean;
    hasOriginTemplate: boolean;
  },
): QuotedRateView[] {
  const allowedSet = new Set(
    options.allowedCarriers.map((c) => c.toLowerCase().trim()).filter(Boolean),
  );

  const mapped: QuotedRateView[] = [];
  for (const raw of rawRates) {
    const view = mapSingleSkydropxRate(raw, allowedSet, options);
    if (view) mapped.push(view);
  }

  mapped.sort((a, b) =>
    a.finalPriceCop !== b.finalPriceCop
      ? a.finalPriceCop - b.finalPriceCop
      : (a.days ?? 99) - (b.days ?? 99),
  );
  flagCheapestAndFastest(mapped);
  return mapped;
}

export function buildSkydropxAddressPayload(
  addr: StructuredShippingAddress,
  isOrigin: boolean,
): Record<string, unknown> {
  const templateId = addr.skydropxAddressTemplateId?.trim();
  if (templateId) {
    return { address_template_id: templateId };
  }
  const refMax = isOrigin ? 30 : 40;
  return {
    name: addr.name.trim().slice(0, 30),
    company: (addr.company || (isOrigin ? "BSK Motorcycle Team" : ""))
      .trim()
      .slice(0, 60),
    street1: addr.street1.trim().slice(0, 45),
    ...(addr.apartmentNumber?.trim()
      ? { apartment_number: addr.apartmentNumber.trim().slice(0, 10) }
      : {}),
    area_level1: addr.areaLevel1.trim(),
    area_level2: addr.areaLevel2.trim(),
    ...(addr.areaLevel3?.trim() ? { area_level3: addr.areaLevel3.trim() } : {}),
    postal_code: addr.postalCode.replace(/\D/g, ""),
    country_code: (addr.countryCode || "CO").toUpperCase(),
    phone: addr.phone.replace(/[^\d+]/g, "").slice(0, 15),
    email: addr.email.trim().toLowerCase(),
    reference: (addr.reference || "Entrega BSKMT").trim().slice(0, refMax),
  };
}
