import type { QuotedRateView, SkydropxRawRate } from "./skydropx.types";

function mapSingleSkydropxRate(
  r: SkydropxRawRate,
  allowedSet: Set<string>,
  options: {
    handlingFeeCop: number;
    freeShippingApplied: boolean;
    hasOriginTemplate: boolean;
    requirePickupOnly?: boolean;
  },
): QuotedRateView | null {
  if (!r.id || !r.provider_name) return null;
  const carrierKey = r.provider_name.toLowerCase().trim();
  if (allowedSet.size > 0 && !allowedSet.has(carrierKey)) return null;

  const hasPickup = Boolean(r.pickup) || Boolean(r.pickup_automatic);
  if (
    options.requirePickupOnly &&
    (!hasPickup || Boolean(r.office_delivery_only))
  ) {
    return null;
  }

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
    requirePickupOnly?: boolean;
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
