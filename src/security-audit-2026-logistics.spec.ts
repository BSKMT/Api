import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
} from "@nestjs/common";
import { computeCartQuoteFingerprint } from "./logistics/logistics-parcel.helpers";
import { resolveQuotationInputs } from "./logistics/logistics-quote-inputs.helpers";
import {
  executeClaimOrVerifyCheckoutShipping,
  executeValidateCheckoutRate,
} from "./logistics/logistics-checkout-rates.helpers";
import { executeGetStaffShipmentDetail } from "./logistics/logistics-staff-queries.helpers";

describe("Security Audit 2026 Remediation — Logistics", () => {
  const baseQuote = {
    skydropxQuotationId: "qt-sec-1",
    userId: "u-1",
    destinationPostalCode: "050001",
    branchId: "branch-A",
    isCustomParcel: false,
    consumedOrderNumber: null,
    cartFingerprint: computeCartQuoteFingerprint(
      [{ productSlug: "chaqueta", quantity: 1 }],
      200_000,
    ),
    itemsSubtotal: 200_000,
    parcel: {
      weightKg: 1.5,
      lengthCm: 35,
      widthCm: 25,
      heightCm: 10,
      declaredAmount: 200_000,
      packageType: "4G",
      consignmentNote: "53101800",
      packageContent: "Chaqueta",
      itemsCount: 1,
    },
    rates: [
      {
        rateId: "rate-1",
        carrierName: "envia",
        carrierDisplayName: "Envia",
        serviceName: "Terrestre",
        finalPriceCop: 15_000,
        days: 2,
        purchasable: true,
      },
    ],
  };

  it("rejects custom parcel quotes, consumed quotes, missing postal codes, and cart mismatches", async () => {
    const makeDeps = (override: Record<string, unknown>) => ({
      quotationModel: {
        findOne: jest.fn().mockReturnValue({
          lean: jest.fn().mockResolvedValue({ ...baseQuote, ...override }),
        }),
      } as never,
    });

    await expect(
      executeValidateCheckoutRate(
        makeDeps({ isCustomParcel: true }),
        "u-1",
        "qt-sec-1",
        "rate-1",
        "050001",
      ),
    ).rejects.toThrow(BadRequestException);

    await expect(
      executeValidateCheckoutRate(
        makeDeps({ consumedOrderNumber: "ORD-OLD" }),
        "u-1",
        "qt-sec-1",
        "rate-1",
        "050001",
      ),
    ).rejects.toThrow(BadRequestException);

    await expect(
      executeValidateCheckoutRate(
        makeDeps({}),
        "u-1",
        "qt-sec-1",
        "rate-1",
        null,
        { requirePostalMatch: true },
      ),
    ).rejects.toThrow(BadRequestException);

    await expect(
      executeValidateCheckoutRate(
        makeDeps({}),
        "u-1",
        "qt-sec-1",
        "rate-1",
        "050001",
        {
          items: [{ productSlug: "casco-pesado", quantity: 3 }],
          itemsSubtotal: 900_000,
        },
      ),
    ).rejects.toThrow(BadRequestException);
  });

  it("ignores non-staff parcel override on order quotes and enforces shipping quote at checkout", async () => {
    const resolved = await resolveQuotationInputs(
      {
        orderModel: {
          findOne: jest.fn().mockReturnValue({
            lean: jest.fn().mockResolvedValue({
              orderNumber: "ORD-1",
              userId: "u-1",
              branchId: "branch-A",
              itemsSubtotal: 200_000,
              items: [{ productSlug: "chaqueta", quantity: 2 }],
            }),
          }),
        } as never,
        productModel: {
          find: jest.fn().mockReturnValue({
            lean: jest
              .fn()
              .mockResolvedValue([
                { slug: "chaqueta", name: "Chaqueta", weightKg: 2.0 },
              ]),
          }),
        } as never,
      } as never,
      "u-1",
      {
        orderNumber: "ORD-1",
        parcel: { weightKg: 0.1, lengthCm: 10, widthCm: 10, heightCm: 5 },
        destination: { postalCode: "050001" },
      },
      {
        defaultParcel: {
          weightKg: 0.8,
          lengthCm: 35,
          widthCm: 25,
          heightCm: 10,
          packageType: "4G",
          consignmentNote: "53101800",
          packageContent: "BSKMT",
        },
      } as never,
      false,
    );
    expect(resolved.parcel.weightKg).toBe(4);
    expect(resolved.isCustomParcel).toBe(true);

    await expect(
      executeClaimOrVerifyCheckoutShipping(
        {
          quotationModel: {} as never,
          httpClient: { isConfigured: () => true } as never,
          skydropxConfig: {
            getOrCreateConfig: jest.fn().mockResolvedValue({
              enabled: true,
              autoQuoteAtCheckout: true,
              freeShippingThresholdCop: 500_000,
              legendFreeShipping: true,
            }),
          } as never,
        },
        {
          userId: "u-1",
          orderNumber: "ORD-NEW",
          verifiedRate: null,
          items: [{ productSlug: "chaqueta", quantity: 1 }],
          itemsSubtotal: 200_000,
          requiresShipping: true,
          allFreeShipping: false,
          membershipLevel: null,
        },
      ),
    ).rejects.toThrow(BadRequestException);

    await expect(
      executeClaimOrVerifyCheckoutShipping(
        {
          quotationModel: {
            findOneAndUpdate: jest.fn().mockResolvedValue(null),
          } as never,
          httpClient: { isConfigured: () => true } as never,
          skydropxConfig: {} as never,
        },
        {
          userId: "u-1",
          orderNumber: "ORD-REPLAY",
          verifiedRate: {
            quotationId: "qt-sec-1",
            rateId: "rate-1",
            carrierName: "envia",
            carrierDisplayName: "Envia",
            serviceName: "Terrestre",
            shippingCost: 15_000,
            estimatedDays: 2,
            branchId: "branch-A",
            parcel: baseQuote.parcel,
            cartFingerprint: baseQuote.cartFingerprint,
            itemsSubtotal: 200_000,
          },
          items: [{ productSlug: "chaqueta", quantity: 1 }],
          itemsSubtotal: 200_000,
          requiresShipping: true,
          allFreeShipping: false,
          membershipLevel: null,
        },
      ),
    ).rejects.toThrow(ConflictException);
  });

  it("fails closed when enforcedBranchId is set and shipment.branchId is null", async () => {
    await expect(
      executeGetStaffShipmentDetail(
        {
          shipmentModel: {
            findOne: jest.fn().mockResolvedValue({
              shipmentCode: "SHP-NULL",
              branchId: null,
            }),
          } as never,
        } as never,
        "SHP-NULL",
        "branch-A",
      ),
    ).rejects.toThrow(ForbiddenException);
  });
});
