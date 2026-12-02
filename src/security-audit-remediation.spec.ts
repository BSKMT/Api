import { createHmac } from "node:crypto";
import { BadRequestException, ForbiddenException } from "@nestjs/common";
import type { ConfigService } from "@nestjs/config";
import { isCsrfExemptPath } from "./bootstrap/security";
import { sanitizeQuery } from "./common/utils/sanitize-query.util";
import { sanitizeForLog } from "./common/utils/log-redact.util";
import { verifyTurnstileAttestation } from "./common/utils/turnstile.util";
import { aggregateOrderItems, calculateItemPricing } from "./shop/shop.helpers";
import {
  assertDeleteAssetPermission,
  assertPdfAllowedForFolder,
  sanitizeClientTags,
  sanitizeFolder,
} from "./cloudinary/cloudinary.utils";
import { CloudinaryUrlService } from "./cloudinary/cloudinary-url.service";
import { UpdateProfileSectionDto } from "./profile/dto/update-profile-section.dto";
import { DeleteProfileSectionDto } from "./profile/dto/delete-profile-section.dto";
import { buildGestorOperationalSection } from "./profile/public-profile-gestor.helpers";
import { buildPrivilegedSection } from "./profile/public-profile-privileged.helpers";
import {
  deserializeProfileIdentifier,
  serializeProfileIdentifier,
} from "./profile/profile-token.helper";
import { MapboxService } from "./mapbox/mapbox.service";
import { sanitizeSibgaCertificateUrl } from "./verifik/verifik-valuation.helpers";
import {
  buildQrTicketPayload,
  generateCheckInCode,
} from "./events/events-checkin.helpers";
import { buildCheckInFilter } from "./gestion/services/gestion-checkin.helpers";
import { sanitizeQrDataUrl, sanitizeUrlProtocol } from "./bird/email.templates";
import { handleWebhookInboundMessage } from "./bird/bird-realtime-webhook.helpers";
import { Logger } from "@nestjs/common";

describe("Security Audit Remediation Regression Suite (2026-12)", () => {
  describe("Bootstrap CSRF path normalization", () => {
    it("allows canonical webhook/internal paths and rejects path traversal bypass attempts", () => {
      expect(isCsrfExemptPath("/api/payments/webhook")).toBe(true);
      expect(isCsrfExemptPath("/api/notifications/renewal-reminder")).toBe(
        true,
      );
      expect(
        isCsrfExemptPath("/api/internal/membership/mem_123/activate"),
      ).toBe(true);
      expect(
        isCsrfExemptPath("/api/internal/membership/mem_123/sweep-expiration"),
      ).toBe(true);

      // Traversal & malformed paths must NEVER be CSRF-exempt
      expect(isCsrfExemptPath("/api/payments/webhook/../admin/delete")).toBe(
        false,
      );
      expect(isCsrfExemptPath("/api/payments/webhook/%2e%2e/users")).toBe(
        false,
      );
      expect(isCsrfExemptPath("/api/payments\\webhook")).toBe(false);
      expect(isCsrfExemptPath("/api/internal/cron/%E0%A4%A")).toBe(false);
    });
  });

  describe("Query sanitization & log injection defense", () => {
    it("strips prototype pollution keys and fails closed past max depth", () => {
      const payload = JSON.parse(
        '{"__proto__":{"polluted":true},"constructor":"bad","prototype":"bad","$ne":1,"ok":"yes"}',
      ) as Record<string, unknown>;
      const cleaned = sanitizeQuery(payload);
      expect(cleaned).toEqual({ ok: "yes" });
      expect(Object.prototype.hasOwnProperty.call(cleaned, "__proto__")).toBe(
        false,
      );
      expect(Object.prototype.hasOwnProperty.call(cleaned, "constructor")).toBe(
        false,
      );

      // Deeply nested object > 10 levels should fail closed (empty object at cutoff)
      let deep: Record<string, unknown> = { $gt: "" };
      for (let i = 0; i < 14; i++) {
        deep = { next: deep };
      }
      const sanitizedDeep = sanitizeQuery(deep);
      expect(JSON.stringify(sanitizedDeep)).not.toContain("$gt");
    });

    it("strips ANSI escape codes and C0/C1/Unicode line separators from logs", () => {
      const malicious = "user\x1b[31mRED\x1b[0m\r\nFAKE_LOG\u2028INJECT\u2029";
      const safe = sanitizeForLog(malicious);
      expect(safe).not.toContain("\x1b");
      expect(safe).not.toContain("\r");
      expect(safe).not.toContain("\n");
      expect(safe).not.toContain("\u2028");
      expect(safe).not.toContain("\u2029");
    });
  });

  describe("Turnstile attestation replay prevention", () => {
    const secret = "turnstile-replay-test-secret-32-chars-min";
    const prevSecret = process.env.TURNSTILE_SECRET_KEY;

    beforeAll(() => {
      process.env.TURNSTILE_SECRET_KEY = secret;
    });

    afterAll(() => {
      if (prevSecret === undefined) delete process.env.TURNSTILE_SECRET_KEY;
      else process.env.TURNSTILE_SECRET_KEY = prevSecret;
    });

    it("accepts a fresh attestation once and rejects replay of the same attestation", () => {
      const ts = String(Math.floor(Date.now() / 1000));
      const action = "b2b-contact";
      const ip = "198.51.100.42";
      const reqId = "22222222-2222-4222-8222-222222222222";
      const sig = createHmac("sha256", secret)
        .update(`${ts}:${action}:${ip}:${reqId}`)
        .digest("hex");
      const header = `${ts}.${sig}`;

      expect(verifyTurnstileAttestation(header, action, ip, reqId)).toBe(true);
      expect(verifyTurnstileAttestation(header, action, ip, reqId)).toBe(false);
    });
  });

  describe("Shop quantity aggregation & pricing bounds (HIGH-03, MED-06)", () => {
    it("aggregates duplicate productSlug entries and rejects >20 combined units", () => {
      expect(
        aggregateOrderItems([
          { productSlug: "chaqueta-bsk", quantity: 5 },
          { productSlug: "chaqueta-bsk", quantity: 10 },
        ]),
      ).toEqual([{ productSlug: "chaqueta-bsk", quantity: 15 }]);

      expect(() =>
        aggregateOrderItems([
          { productSlug: "chaqueta-bsk", quantity: 15 },
          { productSlug: "chaqueta-bsk", quantity: 10 },
        ]),
      ).toThrow(BadRequestException);
    });

    it("clamps memberDiscountPercent to [0, 100] and rejects negative prices", () => {
      expect(() => calculateItemPricing(-1000, 1, 15, true)).toThrow(
        BadRequestException,
      );
      expect(calculateItemPricing(100_000, 1, 150, true).unitPrice).toBe(0);
      expect(calculateItemPricing(100_000, 1, -25, true).unitPrice).toBe(
        100_000,
      );
    });
  });

  describe("Cloudinary upload signature, folder/PDF/delete RBAC & URL validation", () => {
    it("rejects unknown folders, strips forged user_/bsk_ tags, and restricts PDFs to staff document folders", () => {
      expect(() => sanitizeFolder("evil_folder")).toThrow(BadRequestException);
      expect(sanitizeFolder("avatars")).toBe("avatars");

      expect(
        sanitizeClientTags("valid-tag,user_victim,BSK_admin,ok_2"),
      ).toEqual(["valid-tag", "ok_2"]);

      expect(() =>
        assertPdfAllowedForFolder("avatars", "application/pdf", {
          role: "member",
        }),
      ).toThrow(ForbiddenException);
      expect(() =>
        assertPdfAllowedForFolder("documents", "application/pdf", {
          role: "admin",
          authPortal: "console",
        }),
      ).not.toThrow();
    });

    it("enforces module-scoped delete authorization", () => {
      expect(() =>
        assertDeleteAssetPermission("bskmt/products/item-1", {
          userId: "u1",
          role: "gestor",
          subrol: "gestor_eventos",
          authPortal: "fascia",
        }),
      ).toThrow(ForbiddenException);

      expect(() =>
        assertDeleteAssetPermission("bskmt/events/ride-1", {
          userId: "u1",
          role: "gestor",
          subrol: "gestor_eventos",
          authPortal: "fascia",
        }),
      ).not.toThrow();

      expect(() =>
        assertDeleteAssetPermission("bskmt/products/item-1", {
          userId: "a1",
          role: "admin",
          adminPermissions: ["events"],
          authPortal: "console",
        }),
      ).toThrow(ForbiddenException);

      expect(() =>
        assertDeleteAssetPermission("bskmt/products/item-1", {
          userId: "a1",
          role: "admin",
          adminPermissions: ["shop"],
          authPortal: "console",
        }),
      ).not.toThrow();
    });

    it("signs allowed_formats/overwrite/unique_filename/tags/context and rejects hostile URLs in getOptimizedUrl", () => {
      const signMock = jest.fn(() => "mock-sig");
      const urlMock = jest.fn(
        (id: string) =>
          `https://res.cloudinary.com/bskcloud/image/upload/${id}`,
      );
      const fakeCloud = {
        config: () => ({
          api_secret: "secret",
          api_key: "key",
          cloud_name: "bskcloud",
        }),
        utils: { api_sign_request: signMock },
        url: urlMock,
      };
      const cfg = {
        get: (k: string) => {
          if (k === "CLOUDINARY_API_SECRET") return "secret";
          if (k === "CLOUDINARY_API_KEY") return "key";
          if (k === "CLOUDINARY_CLOUD_NAME") return "bskcloud";
          return undefined;
        },
      } as unknown as ConfigService;

      const svc = new CloudinaryUrlService(fakeCloud as never, cfg);
      const sig = svc.generateUploadSignature(
        { folder: "avatars", tags: "moto,user_hijack" },
        "507f1f77bcf86cd799439011",
      );
      expect(sig.allowed_formats).toBe("jpg,jpeg,png,webp,avif,gif");
      expect(sig.overwrite).toBe("false");
      expect(sig.unique_filename).toBe("true");
      expect(sig.tags).toBe("moto,user_507f1f77bcf86cd799439011");
      expect(sig.context).toBe(
        "bsk_module=avatars|bsk_user_id=507f1f77bcf86cd799439011",
      );

      expect(
        svc.getOptimizedUrl(
          "HTTP://res.cloudinary.com/bskcloud/image/upload/bskmt/avatars/a.jpg",
        ),
      ).toBe("");
      expect(svc.getOptimizedUrl("javascript:alert(1)")).toBe("");
      expect(
        svc.getOptimizedUrl(
          "https://res.cloudinary.com/othercloud/image/upload/bskmt/avatars/a.jpg",
        ),
      ).toBe("");
      expect(svc.getOptimizedUrl("bskmt/avatars/../legal/doc")).toBe("");
      expect(
        svc.getOptimizedUrl(
          "https://res.cloudinary.com/bskcloud/image/upload/v123/bskmt/avatars/a.jpg",
        ),
      ).toContain("bskmt/avatars/a");
    });
  });

  describe("Profile sanitization, SOAT expiry, PII scoping & fail-closed tokens", () => {
    it("sanitizes nested arrays recursively and caps array length at 50", () => {
      const cleaned = UpdateProfileSectionDto.sanitize({
        nested: [[{ $where: "bad", ok: "good" }]],
        huge: Array.from({ length: 80 }, (_, i) => `item-${i}`),
      });
      expect(cleaned.nested).toEqual([[{ ok: "good" }]]);
      expect((cleaned.huge as unknown[]).length).toBe(50);
    });

    it("blocks deleting membresia-ecosistema and checks future SOAT expiry date", () => {
      expect(
        DeleteProfileSectionDto.isValidSectionId("membresia-ecosistema"),
      ).toBe(false);

      const section = buildGestorOperationalSection(
        {
          fullName: "Ana Rider",
          phone: "+573001234567",
          personal: {},
          contacto: {},
          moto: { soatVigencia: "2020-01-01" },
          salud: {},
          legal: {},
          membEco: {},
          membershipStatus: {
            status: "ACTIVO",
            isValid: true,
            expiryFormatted: "2027-01-01",
          },
          cuotasProgress: "12 / 12",
        },
        { email: "ana@gmail.com" },
        "gestor",
        "gestor_eventos",
      );
      expect(
        (section.data.vehiculoAcreditado as Record<string, unknown>)
          .soatVigente,
      ).toBe(false);
    });

    it("omits sensitive identity/emergency/vehicle PII for store-only Fascia admins", () => {
      const section = buildPrivilegedSection(
        {
          email: "rider@gmail.com",
          profile: {
            "datos-personales": {
              primerNombre: "Juan",
              numeroDocumento: "1020304050",
            },
            motocicleta: { placaMoto: "ABC12D" },
            contacto: { contactoEmergenciaTelefono: "3109998888" },
          },
        },
        {
          userId: "admin-store",
          role: "admin",
          adminPermissions: ["store"],
          authPortal: "fascia",
        },
        true,
      );
      expect(section).not.toBeNull();
      expect(
        (section?.data.identidad as Record<string, unknown>).numeroDocumento,
      ).toBeUndefined();
      expect(section?.data.contactoEmergencia).toBeUndefined();
      expect(section?.data.vehiculo).toBeUndefined();
    });

    it("round-trips profile tokens in test env with ephemeral key and fails closed in production without secret", () => {
      const prevEnv = process.env.NODE_ENV;
      const prevSecret = process.env.PROFILE_TOKEN_SECRET;
      const prevAuth = process.env.BETTER_AUTH_SECRET;
      try {
        delete process.env.PROFILE_TOKEN_SECRET;
        delete process.env.BETTER_AUTH_SECRET;
        process.env.NODE_ENV = "test";
        const tok = serializeProfileIdentifier(
          "BSK-0001",
          "507f1f77bcf86cd799439011",
        );
        expect(deserializeProfileIdentifier(tok)).toEqual({
          memberNumber: "BSK-0001",
          userId: "507f1f77bcf86cd799439011",
        });

        process.env.NODE_ENV = "production";
        expect(() => serializeProfileIdentifier("BSK-0001")).toThrow();
      } finally {
        process.env.NODE_ENV = prevEnv;
        if (prevSecret === undefined) delete process.env.PROFILE_TOKEN_SECRET;
        else process.env.PROFILE_TOKEN_SECRET = prevSecret;
        if (prevAuth === undefined) delete process.env.BETTER_AUTH_SECRET;
        else process.env.BETTER_AUTH_SECRET = prevAuth;
      }
    });
  });

  describe("Mapbox Colombia bounding box & Verifik SIBGA PII stripping", () => {
    it("rejects out-of-Colombia coordinates without outbound fetch", async () => {
      const cfg = {
        get: (k: string) =>
          k === "MAPBOX_ACCESS_TOKEN" ? "pk.test.token" : undefined,
      } as unknown as ConfigService;
      const svc = new MapboxService(cfg);
      const fetchSpy = jest.fn();
      global.fetch = fetchSpy;

      // Paris coordinates are outside Colombia bounds
      expect(await svc.reverseGeocode(48.8566, 2.3522)).toBeNull();
      expect(
        await svc.getRouteDirections([2.3522, 48.8566], [-74.06, 4.67]),
      ).toBeNull();
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("strips case-variant PII query params from SIBGA certificate URLs", () => {
      const cleaned = sanitizeSibgaCertificateUrl(
        "https://web.mintransporte.gov.co/Sibga/Home/GenerarCertificado?id=1&Nombre=Secret&DOCUMENTO=9999&Email=x@y.com",
      );
      expect(cleaned).not.toBeNull();
      expect(cleaned).not.toContain("Secret");
      expect(cleaned).not.toContain("9999");
      expect(cleaned).not.toContain("x@y.com");
      expect(cleaned).toContain("nombre=&documento=");
    });
  });

  describe("Events/Gestion QR HMAC check-in & Bird webhook/template hardening", () => {
    it("signs QR tickets with HMAC-SHA256, rejects tampered QRs and standalone ObjectId lookups", () => {
      const code = generateCheckInCode("EVT");
      expect(code).toMatch(/^EVT-[A-F0-9]{8}-[A-F0-9]{8}$/);

      const qr = buildQrTicketPayload("EVENT", {
        registrationId: "507f1f77bcf86cd799439011",
        slug: "rodada-sierra",
        checkInCode: code,
        userId: "507f1f77bcf86cd799439022",
      });

      const filter = buildCheckInFilter(qr, "EVENT");
      expect(filter).toEqual({
        _id: "507f1f77bcf86cd799439011",
        checkInCode: code,
        eventSlug: "rodada-sierra",
        userId: "507f1f77bcf86cd799439022",
      });

      // Tampering slug invalidates signature
      const tampered = qr.replace("rodada-sierra", "otro-evento");
      expect(() => buildCheckInFilter(tampered, "EVENT")).toThrow(
        BadRequestException,
      );

      // Raw Mongo ObjectId must never bypass checkInCode
      expect(() =>
        buildCheckInFilter("507f1f77bcf86cd799439011", "EVENT"),
      ).toThrow(BadRequestException);

      // Wrong ticket type rejected
      expect(() => buildCheckInFilter(qr, "COURSE")).toThrow(
        BadRequestException,
      );
    });

    it("sanitizes unsafe protocols in Bird email templates and rethrows webhook processing failures", async () => {
      expect(sanitizeUrlProtocol("javascript:alert(1)")).toBe(
        "https://dash.bskmt.com",
      );
      expect(
        sanitizeUrlProtocol("https://dash.bskmt.com/tickets?a=1&b=2"),
      ).toBe("https://dash.bskmt.com/tickets?a=1&b=2");
      expect(sanitizeQrDataUrl("data:image/svg+xml;base64,PHN2Zz4=")).toBe("");
      expect(
        sanitizeQrDataUrl("data:image/png;base64,iVBORw0KGgoAAAANSUhEUg=="),
      ).toBe("data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==");

      const failingTickets = {
        handleInboundMessage: jest
          .fn()
          .mockRejectedValue(new Error("transient db failure")),
      };
      await expect(
        handleWebhookInboundMessage(
          {
            type: "whatsapp.received",
            data: {
              id: "wam_fail",
              direction: "inbound",
              from: { phone_number: "+573001234567" },
              to: { phone_number: "+573169588444" },
              text: { body: "ayuda" },
            },
          },
          failingTickets as never,
          new Logger("TestBirdWebhook"),
        ),
      ).rejects.toThrow("transient db failure");
    });
  });
});
