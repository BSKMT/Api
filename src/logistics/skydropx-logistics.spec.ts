import { createHmac } from "node:crypto";
import { ForbiddenException } from "@nestjs/common";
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
import { ShipmentStatus } from "./skydropx.types";
import { SkydropxIntegrationConfigSchema } from "./schemas/skydropx-integration-config.schema";
import { ShipmentSchema } from "./schemas/shipment.schema";
import { ShippingQuotationSchema } from "./schemas/shipping-quotation.schema";
import { checkAdminModulePermissions } from "../common/guards/roles.guard";
import { isCsrfExemptPath } from "../bootstrap/security";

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

    it("verifies Authorization: HMAC and X-Skydropx-Signature (hex/base64) and fails closed without secret", () => {
      const digestHex = createHmac("sha256", secret)
        .update(rawBody)
        .digest("hex");
      const digestB64 = createHmac("sha256", secret)
        .update(rawBody)
        .digest("base64");
      expect(
        verifySkydropxWebhookSignature(
          rawBody,
          { authorization: `HMAC ${digestHex}` },
          secret,
        ),
      ).toBe(true);
      expect(
        verifySkydropxWebhookSignature(
          rawBody,
          { "x-skydropx-signature": digestB64 },
          secret,
        ),
      ).toBe(true);
      expect(
        verifySkydropxWebhookSignature(
          rawBody,
          { "x-skydropx-signature": `HMAC ${digestHex}` },
          secret,
        ),
      ).toBe(true);
      expect(
        verifySkydropxWebhookSignature(
          rawBody,
          { authorization: `HMAC ${digestHex}` },
          "",
        ),
      ).toBe(false);
    });

    it("verifies Skydropx HMAC-SHA512 with X-Request-Timestamp and rejects stale replays", () => {
      const nowMs = 1_798_749_250_000;
      const ts = String(Math.floor(nowMs / 1000) - 10);
      const sha512Raw = createHmac("sha512", secret)
        .update(rawBody)
        .digest("hex");
      const sha512TsDot = createHmac("sha512", secret)
        .update(`${ts}.${bodyText}`, "utf8")
        .digest("hex");

      expect(
        verifySkydropxWebhookSignature(
          rawBody,
          {
            "x-skydropx-signature": `HMAC ${sha512Raw}`,
            "x-request-timestamp": ts,
          },
          secret,
          nowMs,
        ),
      ).toBe(true);
      expect(
        verifySkydropxWebhookSignature(
          rawBody,
          {
            "x-skydropx-signature": `HMAC ${sha512TsDot}`,
            "x-request-timestamp": ts,
          },
          secret,
          nowMs,
        ),
      ).toBe(true);
      expect(
        verifySkydropxWebhookSignature(
          rawBody,
          {
            "x-skydropx-signature": `HMAC ${sha512Raw}`,
            "x-request-timestamp": String(Math.floor(nowMs / 1000) - 400),
          },
          secret,
          nowMs,
        ),
      ).toBe(false);
    });

    it("strips prototype-pollution keys from webhook JSON and maps all Skydropx shipment and pickup statuses", () => {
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
      expect(mapSkydropxStatusToShipmentStatus("in_return", null)).toBe(
        ShipmentStatus.RETURNED,
      );
      expect(mapSkydropxStatusToShipmentStatus("delivery_attemp", null)).toBe(
        ShipmentStatus.EXCEPTION,
      );
      expect(
        mapSkydropxStatusToShipmentStatus("delivered_to_brach", null),
      ).toBe(ShipmentStatus.DELIVERED);
      expect(mapSkydropxStatusToShipmentStatus("error", null)).toBe(
        ShipmentStatus.ERROR,
      );

      const pickupEvt = extractSkydropxWebhookEvent({
        event: "pickup.collected",
        data: {
          id: "pk_99",
          type: "pickups",
          attributes: { status: "collected" },
        },
      });
      expect(pickupEvt.isPickupEvent).toBe(true);
      expect(pickupEvt.skydropxPickupId).toBe("pk_99");
      expect(pickupEvt.skydropxShipmentId).toBeNull();
    });

    it("extracts shipment, order, and pickup IDs from JSON:API relationships in packages and pickups webhooks", () => {
      const pkgEvt = extractSkydropxWebhookEvent({
        data: {
          id: "pkg_777",
          type: "packages",
          attributes: {
            tracking_number: "IR987654321CO",
            tracking_status: "in_transit",
            tracking_url_provider:
              "https://tracking.skydropx.com/IR987654321CO",
          },
          relationships: {
            shipment: { data: { id: "shp_456", type: "shipments" } },
            order: { data: { id: "ord_789", type: "orders" } },
          },
        },
      });
      expect(pkgEvt.eventType).toBe("packages");
      expect(pkgEvt.isPickupEvent).toBe(false);
      expect(pkgEvt.skydropxShipmentId).toBe("shp_456");
      expect(pkgEvt.skydropxOrderId).toBe("ord_789");
      expect(pkgEvt.trackingNumber).toBe("IR987654321CO");
      expect(pkgEvt.trackingUrl).toBe(
        "https://tracking.skydropx.com/IR987654321CO",
      );

      const pickupRelEvt = extractSkydropxWebhookEvent({
        data: {
          id: "pk_321",
          type: "pickups",
          attributes: { status: "scheduled" },
          relationships: {
            shipments: { data: [{ id: "shp_456", type: "shipments" }] },
            order_id: "ord_789",
          },
        },
      });
      expect(pickupRelEvt.eventType).toBe("pickups");
      expect(pickupRelEvt.isPickupEvent).toBe(true);
      expect(pickupRelEvt.skydropxPickupId).toBe("pk_321");
      expect(pickupRelEvt.skydropxShipmentId).toBe("shp_456");
      expect(pickupRelEvt.skydropxOrderId).toBe("ord_789");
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
