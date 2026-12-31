import { BadRequestException, Logger } from "@nestjs/common";
import type { ConfigService } from "@nestjs/config";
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

describe("Security Audit Domain Controls Regression Suite (2026-12)", () => {
  describe("Profile sanitization, SOAT expiry, PII scoping & fail-closed tokens", () => {
    it("sanitizes nested arrays recursively and caps array length at 50", () => {
      const cleaned = UpdateProfileSectionDto.sanitize({
        nested: [[{ $where: "bad", ok: "good" }]],
        huge: Array.from({ length: 80 }, (_, i) => `item-${i}`),
      });
      expect(cleaned.nested).toEqual([[{ ok: "good" }]]);
      expect(cleaned.huge as unknown[]).toHaveLength(50);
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
