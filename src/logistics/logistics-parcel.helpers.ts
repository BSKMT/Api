import { createHash, randomInt } from "node:crypto";
import type { Request } from "express";
import type { BranchDocument } from "../inventory/schemas/branch.schema";
import type {
  SkydropxIntegrationConfig,
  SkydropxIntegrationConfigDocument,
} from "./schemas/skydropx-integration-config.schema";
import {
  type ShipmentOriginSnapshot,
  type ShipmentParcelSnapshot,
  type ShipmentRecipientSummary,
  type SkydropxAuditContext,
  type StructuredShippingAddress,
} from "./skydropx.types";

export { mapAndRankSkydropxRates } from "./logistics-rates.helpers";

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

export function computeCartQuoteFingerprint(
  items: Array<{ productSlug: string; quantity: number }>,
  itemsSubtotal: number,
): string {
  const bySlug = new Map<string, number>();
  for (const item of items) {
    const slug = item.productSlug?.trim();
    if (!slug) continue;
    bySlug.set(
      slug,
      (bySlug.get(slug) ?? 0) + Math.max(0, Math.trunc(item.quantity)),
    );
  }
  const canonical = Array.from(bySlug.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([slug, qty]) => `${slug}:${qty}`)
    .join("|");
  return createHash("sha256")
    .update(`${canonical}#${Math.round(itemsSubtotal)}`)
    .digest("hex");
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
