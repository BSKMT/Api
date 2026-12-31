import { BadRequestException } from "@nestjs/common";
import {
  computeParcelFromProducts,
  mapAndRankSkydropxRates,
} from "./logistics-parcel.helpers";
import { LogisticsService } from "./logistics.service";

describe("Skydropx Rate Ranking, Parcel Aggregation & Checkout Integrity", () => {
  it("filters unverified origin-verification rates and flags cheapest/fastest", () => {
    const ranked = mapAndRankSkydropxRates(
      [
        {
          id: "rate-inter",
          success: true,
          provider_name: "interrapidisimo",
          provider_display_name: "Inter Rapidísimo",
          provider_service_name: "Mensajeria Express",
          provider_service_code: "mensajeria",
          currency_code: "COP",
          total: "21722.83",
          days: 1,
          requires_origin_verification: true,
        },
        {
          id: "rate-envia",
          success: true,
          provider_name: "envia",
          provider_display_name: "Envia",
          provider_service_name: "Paquete Terrestre",
          provider_service_code: "paquete_terrestre",
          currency_code: "COP",
          total: "15152.41",
          days: 2,
          requires_origin_verification: false,
        },
        {
          id: "rate-coord",
          success: true,
          provider_name: "coordinadora",
          provider_display_name: "Coordinadora",
          provider_service_name: "Standard",
          provider_service_code: "standard",
          currency_code: "COP",
          total: "28029.65",
          days: 1,
          pickup: true,
          requires_origin_verification: false,
        },
      ],
      {
        allowedCarriers: [],
        handlingFeeCop: 0,
        freeShippingApplied: false,
        hasOriginTemplate: false,
      },
    );

    expect(ranked).toHaveLength(2);
    expect(ranked[0].rateId).toBe("rate-envia");
    expect(ranked[0].isCheapest).toBe(true);
    expect(ranked[1].rateId).toBe("rate-coord");
    expect(ranked[1].isFastest).toBe(true);
  });

  it("enforces requirePickupOnly by excluding non-pickup and office-only carrier rates", () => {
    const ranked = mapAndRankSkydropxRates(
      [
        {
          id: "rate-envia",
          success: true,
          provider_name: "envia",
          provider_display_name: "Envia",
          provider_service_name: "Paquete Terrestre",
          provider_service_code: "paquete_terrestre",
          currency_code: "COP",
          total: "10506",
          days: 1,
          pickup: false,
          pickup_automatic: false,
          office_delivery: false,
          office_delivery_only: false,
        },
        {
          id: "rate-servi",
          success: true,
          provider_name: "servientrega",
          provider_display_name: "Servientrega",
          provider_service_name: "Standard",
          provider_service_code: "standard",
          currency_code: "COP",
          total: "10758",
          days: 6,
          pickup: false,
          pickup_automatic: false,
          office_delivery: true,
          office_delivery_only: false,
        },
        {
          id: "rate-coord",
          success: true,
          provider_name: "coordinadora",
          provider_display_name: "Coordinadora",
          provider_service_name: "Standard",
          provider_service_code: "standard",
          currency_code: "COP",
          total: "16384",
          days: 1,
          pickup: true,
          pickup_automatic: false,
          office_delivery: true,
          office_delivery_only: false,
        },
        {
          id: "rate-office-only",
          success: true,
          provider_name: "interrapidisimo",
          provider_display_name: "Inter Rapidísimo",
          provider_service_name: "Solo Oficina",
          provider_service_code: "office_only",
          currency_code: "COP",
          total: "12000",
          days: 2,
          pickup: true,
          office_delivery_only: true,
        },
      ],
      {
        allowedCarriers: [],
        handlingFeeCop: 0,
        freeShippingApplied: false,
        hasOriginTemplate: true,
        requirePickupOnly: true,
      },
    );

    expect(ranked).toHaveLength(1);
    expect(ranked[0].rateId).toBe("rate-coord");
    expect(ranked[0].pickup).toBe(true);
    expect(ranked[0].isCheapest).toBe(true);
    expect(ranked[0].isFastest).toBe(true);
  });

  it("aggregates multi-item parcels safely using product defaults", () => {
    const { parcel, allFreeShipping } = computeParcelFromProducts(
      [
        {
          product: {
            name: "Buso BSKMT Core",
            weightKg: 0.7,
            lengthCm: 35,
            widthCm: 25,
            heightCm: 8,
            packageType: "4G",
            consignmentNote: "53101800",
            freeShipping: false,
          },
          quantity: 2,
        },
      ],
      {
        defaultParcel: {
          weightKg: 0.8,
          lengthCm: 35,
          widthCm: 25,
          heightCm: 10,
          packageType: "4G",
          consignmentNote: "53101800",
          packageContent: "Indumentaria BSKMT",
        },
      },
      370_000,
    );
    expect(allFreeShipping).toBe(false);
    expect(parcel.weightKg).toBe(1.4);
    expect(parcel.heightCm).toBe(16);
    expect(parcel.declaredAmount).toBe(370_000);
    expect(parcel.itemsCount).toBe(2);
  });

  it("prevents checkout BOLA/tampering by validating userId and postalCode on ShippingQuotation", async () => {
    const quotationModel = {
      findOne: () => ({
        lean: () =>
          Promise.resolve({
            skydropxQuotationId: "qt-1",
            userId: "user-A",
            destinationPostalCode: "050001",
            branchId: "branch-1",
            parcel: {
              weightKg: 1,
              lengthCm: 30,
              widthCm: 20,
              heightCm: 10,
              declaredAmount: 185_000,
              packageType: "4G",
              consignmentNote: "53101800",
              packageContent: "Hoodie",
              itemsCount: 1,
            },
            rates: [
              {
                rateId: "rate-1",
                carrierName: "envia",
                carrierDisplayName: "Envia",
                serviceName: "Paquete Terrestre",
                serviceCode: "paquete_terrestre",
                currency: "COP",
                basePrice: 15153,
                finalPriceCop: 15153,
                days: 1,
                pickup: false,
                pickupAutomatic: false,
                officeDelivery: false,
                officeDeliveryOnly: false,
                requiresOriginVerification: false,
                purchasable: true,
                protectionValueTotal: 0,
                totalWithProtection: 15153,
              },
            ],
          }),
      }),
    };

    const svc = new LogisticsService(
      {} as never,
      quotationModel as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      { get: () => "https://dash.bskmt.com" } as never,
      { recordEvent: async () => {} } as never,
    );

    // Mismatched postal code fails
    await expect(
      svc.validateCheckoutRate("user-A", "qt-1", "rate-1", "110111"),
    ).rejects.toThrow(BadRequestException);

    // Matching postal code resolves server-verified price
    const verified = await svc.validateCheckoutRate(
      "user-A",
      "qt-1",
      "rate-1",
      "050001",
    );
    expect(verified.shippingCost).toBe(15153);
    expect(verified.carrierDisplayName).toBe("Envia");

    // Label purchase without confirmPurchase: true is refused
    await expect(
      svc.purchaseLabelForOrder(
        "ORD-123",
        { rateId: "rate-1", confirmPurchase: false },
        "staff-1",
        null,
        {
          requestId: "req-1",
          clientIp: "127.0.0.1",
          path: "/",
          method: "POST",
        },
      ),
    ).rejects.toThrow(BadRequestException);
  });
});
