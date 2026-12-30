import { createHmac } from "node:crypto";
import { BadRequestException, ForbiddenException } from "@nestjs/common";
import {
  isAllowedLabelPdfUrl,
  validateSafeSkydropxBaseUrl,
} from "./skydropx-http.client";
import {
  extractSkydropxWebhookEvent,
  mapSkydropxStatusToShipmentStatus,
  parseSafeWebhookJson,
  sanitizeExternalHttpsUrl,
  verifySkydropxWebhookSignature,
} from "./skydropx-webhook.helpers";
import {
  computeParcelFromProducts,
  mapAndRankSkydropxRates,
} from "./logistics-parcel.helpers";
import { ShipmentStatus } from "./skydropx.types";
import { SkydropxIntegrationConfigSchema } from "./schemas/skydropx-integration-config.schema";
import { ShipmentSchema } from "./schemas/shipment.schema";
import { ShippingQuotationSchema } from "./schemas/shipping-quotation.schema";
import { checkAdminModulePermissions } from "../common/guards/roles.guard";
import { isCsrfExemptPath } from "../bootstrap/security";
import { LogisticsService } from "./logistics.service";

describe("Skydropx Logistics Security & Domain Suite", () => {
  it("compiles all 3 Skydropx Mongoose schemas cleanly (Rspack guard)", () => {
    expect(SkydropxIntegrationConfigSchema.path("configKey")).toBeDefined();
    expect(SkydropxIntegrationConfigSchema.path("environment")).toBeDefined();
    expect(ShipmentSchema.path("shipmentCode")).toBeDefined();
    expect(ShipmentSchema.path("sourceType")).toBeDefined();
    expect(ShipmentSchema.path("status")).toBeDefined();
    expect(ShipmentSchema.path("recipientPiiEncrypted")).toBeDefined();
    expect(ShippingQuotationSchema.path("skydropxQuotationId")).toBeDefined();
    expect(ShippingQuotationSchema.path("expiresAt")).toBeDefined();
  });

  describe("SSRF & URL allowlist hardening", () => {
    it("accepts official Skydropx HTTPS base URLs and rejects SSRF targets", () => {
      expect(
        validateSafeSkydropxBaseUrl("https://pro.skydropx.com/api/v1/"),
      ).toBe("https://pro.skydropx.com/api/v1");
      expect(
        validateSafeSkydropxBaseUrl("https://sb-pro.skydropx.com/api/v1"),
      ).toBe("https://sb-pro.skydropx.com/api/v1");

      expect(() =>
        validateSafeSkydropxBaseUrl("https://evil.example.com/api/v1"),
      ).toThrow();
      expect(() =>
        validateSafeSkydropxBaseUrl(
          "https://user:pass@pro.skydropx.com/api/v1",
        ),
      ).toThrow();
      expect(() =>
        validateSafeSkydropxBaseUrl("https://pro.skydropx.com:8443/api/v1"),
      ).toThrow();
      expect(() =>
        validateSafeSkydropxBaseUrl("http://169.254.169.254/latest/meta-data"),
      ).toThrow();
    });

    it("enforces strict HTTPS allowlist on proxied label PDFs and tracking URLs", () => {
      expect(
        isAllowedLabelPdfUrl("https://pro.skydropx.com/labels/guia-12345.pdf"),
      ).toBe(true);
      expect(
        isAllowedLabelPdfUrl(
          "https://skydropx-labels.s3.amazonaws.com/abc.pdf",
        ),
      ).toBe(true);
      expect(
        isAllowedLabelPdfUrl("http://pro.skydropx.com/labels/guia.pdf"),
      ).toBe(false);
      expect(
        isAllowedLabelPdfUrl("https://169.254.169.254/latest/meta-data"),
      ).toBe(false);
      expect(isAllowedLabelPdfUrl("https://attacker.com/guia.pdf")).toBe(false);

      expect(
        sanitizeExternalHttpsUrl("https://www.coordinadora.com/rastreo?g=123"),
      ).toBe("https://www.coordinadora.com/rastreo?g=123");
      expect(sanitizeExternalHttpsUrl("javascript:alert(1)")).toBeNull();
      expect(sanitizeExternalHttpsUrl("https://127.0.0.1/admin")).toBeNull();
    });
  });

  describe("Webhook HMAC-SHA256 verification & anti-replay", () => {
    const secret = "whsec_skydropx_test_secret_1234567890";
    const bodyText = JSON.stringify({
      event: "tracking.updated",
      data: {
        id: "shp_991",
        attributes: {
          master_tracking_number: "CO123456789",
          tracking_status: "in_transit",
          location: "Medellín, Antioquia",
        },
      },
    });
    const rawBody = Buffer.from(bodyText, "utf8");

    it("verifies timestamped t=...,v1=... HMAC signatures and rejects replays", () => {
      const nowMs = 1_770_000_000_000;
      const ts = Math.floor(nowMs / 1000);
      const validV1 = createHmac("sha256", secret)
        .update(`${ts}.${bodyText}`, "utf8")
        .digest("hex");

      expect(
        verifySkydropxWebhookSignature(
          rawBody,
          { "x-skydropx-signature": `t=${ts},v1=${validV1}` },
          secret,
          nowMs,
        ),
      ).toBe(true);

      // Tampered payload fails
      expect(
        verifySkydropxWebhookSignature(
          Buffer.from(`${bodyText} `, "utf8"),
          { "x-skydropx-signature": `t=${ts},v1=${validV1}` },
          secret,
          nowMs,
        ),
      ).toBe(false);

      // Replay older than 5 minutes fails
      expect(
        verifySkydropxWebhookSignature(
          rawBody,
          { "x-skydropx-signature": `t=${ts - 400},v1=${validV1}` },
          secret,
          nowMs,
        ),
      ).toBe(false);
    });

    it("verifies Authorization: HMAC and fails closed without secret", () => {
      const digest = createHmac("sha256", secret).update(rawBody).digest("hex");
      expect(
        verifySkydropxWebhookSignature(
          rawBody,
          { authorization: `HMAC ${digest}` },
          secret,
        ),
      ).toBe(true);
      expect(
        verifySkydropxWebhookSignature(
          rawBody,
          { authorization: `HMAC ${digest}` },
          "",
        ),
      ).toBe(false);
    });

    it("strips prototype-pollution keys from webhook JSON and maps statuses", () => {
      const safe = parseSafeWebhookJson(
        '{"__proto__":{"polluted":true},"data":{"id":"shp_1","attributes":{"tracking_status":"out_for_delivery","master_tracking_number":"ENV123"}}}',
      );
      expect(safe).not.toBeNull();
      expect(Object.prototype.hasOwnProperty.call(safe, "__proto__")).toBe(
        false,
      );
      const parsed = extractSkydropxWebhookEvent(safe!);
      expect(parsed.skydropxShipmentId).toBe("shp_1");
      expect(parsed.trackingNumber).toBe("ENV123");
      expect(
        mapSkydropxStatusToShipmentStatus(parsed.trackingStatus, null),
      ).toBe(ShipmentStatus.OUT_FOR_DELIVERY);
    });
  });

  describe("Rate ranking, parcel aggregation & server-side checkout integrity", () => {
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

  describe("RBAC & CSRF Security Boundaries", () => {
    it("enforces RolesGuard store/inventory permissions on /api/admin/logistics", () => {
      expect(() =>
        checkAdminModulePermissions(
          ["store"],
          "/api/admin/logistics/shipments",
        ),
      ).not.toThrow();
      expect(() =>
        checkAdminModulePermissions(
          ["inventory"],
          "/api/admin/logistics/shipments",
        ),
      ).not.toThrow();
      expect(() =>
        checkAdminModulePermissions(
          ["support"],
          "/api/admin/logistics/shipments",
        ),
      ).toThrow(ForbiddenException);
    });

    it("exempts Skydropx webhooks and cron from browser CSRF while keeping normal routes protected", () => {
      expect(isCsrfExemptPath("/api/logistics/skydropx/webhook")).toBe(true);
      expect(isCsrfExemptPath("/api/logistics/skydropx/webhook/batch")).toBe(
        true,
      );
      expect(
        isCsrfExemptPath("/api/internal/cron/logistics-tracking-sync"),
      ).toBe(true);
      expect(isCsrfExemptPath("/api/logistics/quote")).toBe(false);
    });
  });
});
