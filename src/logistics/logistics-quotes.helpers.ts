import { randomBytes } from "node:crypto";
import { BadRequestException } from "@nestjs/common";
import {
  mapAndRankSkydropxRates,
  resolveOriginAddressForBranch,
} from "./logistics-parcel.helpers";
import { resolveOriginBranch } from "./logistics-address.helpers";
import { resolveQuotationInputs } from "./logistics-quote-inputs.helpers";
import {
  QUOTATION_TTL_MS,
  type LogisticsDeps,
} from "./logistics-context.types";
import type { QuotedRateView, ShipmentParcelSnapshot } from "./skydropx.types";
import type { QuoteShippingDto } from "./dto/logistics.dto";

export {
  executeClaimOrVerifyCheckoutShipping,
  executeReleaseCheckoutQuotation,
  executeValidateCheckoutRate,
} from "./logistics-checkout-rates.helpers";

export async function executeQuoteShipping(
  deps: LogisticsDeps,
  actorUserId: string,
  dto: QuoteShippingDto,
  isStaffContext = false,
  enforcedBranchId: string | null = null,
): Promise<{
  quotationId: string;
  origin: {
    city: string;
    department: string;
    postalCode: string;
    branchId: string | null;
  };
  destination: {
    city: string;
    department: string;
    postalCode: string;
    countryCode: string;
  };
  parcel: ShipmentParcelSnapshot;
  freeShippingApplied: boolean;
  rates: QuotedRateView[];
  expiresAt: Date;
}> {
  const config = await deps.skydropxConfig.assertOperational();
  if (!isStaffContext && !config.autoQuoteAtCheckout) {
    throw new BadRequestException(
      "La cotización automática de envíos está desactivada temporalmente.",
    );
  }

  const {
    branchId,
    parcel,
    freeShippingApplied,
    cartFingerprint,
    itemsSubtotal,
    isCustomParcel,
  } = await resolveQuotationInputs(
    deps,
    actorUserId,
    dto,
    config,
    isStaffContext,
    enforcedBranchId,
  );

  const branch = await resolveOriginBranch(
    deps.branchModel,
    branchId,
    config.defaultOriginBranchId,
  );
  const { address: originAddr, snapshot: originSnapshot } =
    resolveOriginAddressForBranch(branch, config);

  const destCountry = (dto.destination.countryCode || "CO").toUpperCase();
  const destPostal = dto.destination.postalCode.replace(/\D/g, "");
  const destCity = dto.destination.areaLevel2?.trim() || "";
  const destDept = dto.destination.areaLevel1?.trim() || "";

  const addressFromPayload: Record<string, unknown> =
    originAddr.skydropxAddressTemplateId
      ? { address_template_id: originAddr.skydropxAddressTemplateId }
      : {
          postal_code: originAddr.postalCode,
          area_level1: originAddr.areaLevel1,
          area_level2: originAddr.areaLevel2,
          country_code: originAddr.countryCode,
        };

  const addressToPayload: Record<string, unknown> = {
    postal_code: destPostal,
    country_code: destCountry,
    ...(destDept ? { area_level1: destDept } : {}),
    ...(destCity ? { area_level2: destCity } : {}),
    ...(dto.destination.areaLevel3?.trim()
      ? { area_level3: dto.destination.areaLevel3.trim() }
      : {}),
  };

  const useProtection =
    dto.packageProtected ?? Boolean(config.enableProtectionByDefault);
  const quotationPayload: Record<string, unknown> = {
    address_from: addressFromPayload,
    address_to: addressToPayload,
    declared_amount: parcel.declaredAmount,
    parcels: [
      {
        weight: parcel.weightKg,
        length: parcel.lengthCm,
        width: parcel.widthCm,
        height: parcel.heightCm,
        distance_unit: "CM",
        mass_unit: "KG",
        declared_amount: parcel.declaredAmount,
        package_protected: useProtection,
        ...(useProtection ? { declared_value: parcel.declaredAmount } : {}),
      },
    ],
    ...(dto.requestedCarriers && dto.requestedCarriers.length > 0
      ? { requested_carriers: dto.requestedCarriers }
      : {}),
  };

  const skydropxRes =
    await deps.httpClient.createAndPollQuotation(quotationPayload);
  if (!skydropxRes.ok) {
    throw new BadRequestException(skydropxRes.message);
  }

  const rawQuotation = skydropxRes.data;
  const skydropxQuotationId =
    rawQuotation.id || `qt-${Date.now()}-${randomBytes(4).toString("hex")}`;
  const rates = mapAndRankSkydropxRates(rawQuotation.rates ?? [], {
    allowedCarriers: config.allowedCarriers ?? [],
    handlingFeeCop: isStaffContext ? 0 : (config.handlingFeeCop ?? 0),
    freeShippingApplied,
    hasOriginTemplate: Boolean(originSnapshot.skydropxAddressTemplateId),
    requirePickupOnly: config.requirePickupOnly !== false,
  });

  const expiresAt = new Date(Date.now() + QUOTATION_TTL_MS);
  await deps.quotationModel.findOneAndUpdate(
    { skydropxQuotationId },
    {
      $set: {
        userId: actorUserId,
        skydropxQuotationId,
        branchId: originSnapshot.branchId,
        originPostalCode: originSnapshot.postalCode,
        destinationPostalCode: destPostal,
        destinationCity: destCity || destPostal,
        destinationDepartment: destDept || "Colombia",
        destinationCountryCode: destCountry,
        originSnapshot,
        parcel,
        rates,
        freeShippingApplied,
        cartFingerprint,
        itemsSubtotal,
        isCustomParcel,
        consumedOrderNumber: null,
        expiresAt,
      },
    },
    { upsert: true, returnDocument: "after" },
  );

  return {
    quotationId: skydropxQuotationId,
    origin: {
      city: originSnapshot.city,
      department: originSnapshot.department,
      postalCode: originSnapshot.postalCode,
      branchId: originSnapshot.branchId,
    },
    destination: {
      city: destCity || destPostal,
      department: destDept || "Colombia",
      postalCode: destPostal,
      countryCode: destCountry,
    },
    parcel,
    freeShippingApplied,
    rates,
    expiresAt,
  };
}
