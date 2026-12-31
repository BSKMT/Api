import * as crypto from "node:crypto";
import { BadRequestException } from "@nestjs/common";
import type { SecurityAuditService } from "../common/audit/security-audit.service";
import { validateConfig } from "../config/config.validation";
import {
  BOLD_API_BASE_URL,
  buildBoldCheckoutConfig,
  canTransitionBoldStatus,
  generateBoldIntegritySignatureShared,
  mapBoldWebhookStatus,
  normalizeBoldAmount,
  parseBoldWebhookJson,
  sanitizeBoldDescription,
  verifyBoldWebhookSignatureShared,
} from "./bold.helpers";
import {
  makeBoldConfigService,
  makeBoldLoggerMock,
  signBoldBody,
} from "./bold-payments.test-helpers";

describe("Bold Payment Gateway Protocol & Security", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe("Checkout Config, Integrity Signature & Input Sanitization", () => {
    it("generates exact SHA-256 integrity signature and uses unified payments.api.bold.co host even in sandbox", () => {
      const cfg = makeBoldConfigService({ BOLD_ENVIRONMENT: "sandbox" });
      const result = buildBoldCheckoutConfig(
        cfg,
        "SHOP-abc12345-1761060600000-deadbeef",
        59900,
        "Compra Tienda BSK https://evil.example/phish   Casco Integral",
      );

      const expectedHash = crypto
        .createHash("sha256")
        .update(
          "SHOP-abc12345-1761060600000-deadbeef59900COPtest_secret_key_super_secret",
        )
        .digest("hex");

      expect(result.baseUrl).toBe(BOLD_API_BASE_URL);
      expect(result.apiKey).toBe("test_identity_key_123456");
      expect(result.publicKey).toBe("test_identity_key_123456");
      expect(result.amount).toBe(59900);
      expect(result.currency).toBe("COP");
      expect(result.integritySignature).toBe(expectedHash);
      expect(result.description).toBe("Compra Tienda BSK Casco Integral");
    });

    it("falls back to legacy BOLD_PUBLIC_KEY only when BOLD_IDENTITY_KEY is unset", () => {
      const cfg = makeBoldConfigService({ BOLD_IDENTITY_KEY: "" });
      const result = buildBoldCheckoutConfig(
        cfg,
        "SHOP-fallback-1",
        10000,
        "Fallback Bold Key",
      );
      expect(result.apiKey).toBe("test_public_key_123456");
      expect(result.publicKey).toBe("test_public_key_123456");
    });

    it("rejects amounts below Bold 1000 COP minimum and invalid order IDs", () => {
      const cfg = makeBoldConfigService();
      expect(() => normalizeBoldAmount(999)).toThrow(BadRequestException);
      expect(() =>
        generateBoldIntegritySignatureShared(cfg, "INVALID SPACE!", 10000),
      ).toThrow(BadRequestException);
      expect(() =>
        generateBoldIntegritySignatureShared(cfg, "A".repeat(61), 10000),
      ).toThrow(BadRequestException);
    });

    it("clamps descriptions to 100 chars and falls back when stripped to <2 chars", () => {
      expect(sanitizeBoldDescription("https://bskmt.com/test")).toBe(
        "Pago BSK Motorcycle Team",
      );
      expect(sanitizeBoldDescription("A".repeat(140))).toHaveLength(100);
    });

    it("trims BOLD_* env keys and rejects internal whitespace/CRLF in config validation", () => {
      const base = {
        MONGODB_URI: "mongodb+srv://user:pass@cluster.example.net/db",
        BETTER_AUTH_SECRET: "a".repeat(32),
        CORS_ORIGIN: "https://dash.bskmt.com",
        CRON_SECRET: "b".repeat(20),
        BOLD_IDENTITY_KEY: "  id_key_clean  ",
        BOLD_SECRET_KEY: "  sec_key_clean  ",
        BOLD_PUBLIC_KEY: "  pub_key_clean  ",
      };
      const validated = validateConfig(base);
      expect(validated.BOLD_IDENTITY_KEY).toBe("id_key_clean");
      expect(validated.BOLD_SECRET_KEY).toBe("sec_key_clean");
      expect(validated.BOLD_PUBLIC_KEY).toBe("pub_key_clean");

      expect(() =>
        validateConfig({
          ...base,
          BOLD_IDENTITY_KEY: "bad_key\r\nX-Injected: 1",
        }),
      ).toThrow(/BOLD_IDENTITY_KEY/);
    });
  });

  describe("Webhook HMAC-SHA256 Verification & State Machine", () => {
    it("verifies valid lowercase and uppercase x-bold-signature headers", () => {
      const cfg = makeBoldConfigService();
      const logger = makeBoldLoggerMock();
      const rawBody = Buffer.from(
        JSON.stringify({ id: "evt-1", type: "SALE_APPROVED" }),
        "utf8",
      );
      const sig = signBoldBody(rawBody, "test_secret_key_super_secret");

      expect(() =>
        verifyBoldWebhookSignatureShared(cfg, logger, rawBody, sig),
      ).not.toThrow();
      expect(() =>
        verifyBoldWebhookSignatureShared(
          cfg,
          logger,
          rawBody,
          `  ${sig.toUpperCase()}  `,
        ),
      ).not.toThrow();
    });

    it("rejects invalid signatures, records audit event, and blocks empty-secret signatures in production", () => {
      const cfg = makeBoldConfigService({
        BOLD_ENVIRONMENT: "production",
        NODE_ENV: "production",
      });
      const logger = makeBoldLoggerMock();
      const recordEvent = jest.fn().mockResolvedValue(null);
      const auditService = { recordEvent } as unknown as SecurityAuditService;
      const rawBody = Buffer.from('{"id":"evt-2","type":"SALE_APPROVED"}');

      const emptySecretSig = signBoldBody(rawBody, "");
      expect(() =>
        verifyBoldWebhookSignatureShared(cfg, logger, rawBody, emptySecretSig, {
          auditService,
        }),
      ).toThrow(BadRequestException);
      expect(recordEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          eventType: "BOLD_WEBHOOK_INVALID_SIGNATURE",
        }),
      );
    });

    it("accepts empty-secret Bold test webhook ONLY in non-production sandbox mode when explicitly opted in", () => {
      const cfg = makeBoldConfigService({
        BOLD_ENVIRONMENT: "sandbox",
        NODE_ENV: "development",
      });
      const logger = makeBoldLoggerMock();
      const rawBody = Buffer.from('{"id":"evt-test","type":"SALE_APPROVED"}');
      const emptySecretSig = signBoldBody(rawBody, "");
      const prevFlag = process.env.BOLD_ALLOW_SANDBOX_TEST_WEBHOOK;

      try {
        delete process.env.BOLD_ALLOW_SANDBOX_TEST_WEBHOOK;
        expect(() =>
          verifyBoldWebhookSignatureShared(
            cfg,
            logger,
            rawBody,
            emptySecretSig,
          ),
        ).toThrow(BadRequestException);

        process.env.BOLD_ALLOW_SANDBOX_TEST_WEBHOOK = "true";
        expect(() =>
          verifyBoldWebhookSignatureShared(
            cfg,
            logger,
            rawBody,
            emptySecretSig,
          ),
        ).not.toThrow();
      } finally {
        if (prevFlag === undefined) {
          delete process.env.BOLD_ALLOW_SANDBOX_TEST_WEBHOOK;
        } else {
          process.env.BOLD_ALLOW_SANDBOX_TEST_WEBHOOK = prevFlag;
        }
      }
    });

    it("rejects malformed JSON and arrays with 400 BadRequestException", () => {
      expect(() => parseBoldWebhookJson(Buffer.from(""))).toThrow(
        BadRequestException,
      );
      expect(() => parseBoldWebhookJson(Buffer.from("{bad-json"))).toThrow(
        BadRequestException,
      );
      expect(() => parseBoldWebhookJson(Buffer.from("[]"))).toThrow(
        BadRequestException,
      );
    });

    it("maps VOID_REJECTED to null, allows retry approvals from REJECTED/FAILED, and blocks APPROVED regression or VOIDED re-approval", () => {
      expect(mapBoldWebhookStatus("VOID_REJECTED")).toBeNull();
      expect(mapBoldWebhookStatus("VOID_APPROVED")).toBe("VOIDED");
      expect(mapBoldWebhookStatus("SALE_APPROVED")).toBe("APPROVED");
      expect(mapBoldWebhookStatus("SALE_REJECTED")).toBe("REJECTED");

      expect(canTransitionBoldStatus("PENDING", "APPROVED")).toBe(true);
      expect(canTransitionBoldStatus("PROCESSING", "APPROVED")).toBe(true);
      expect(canTransitionBoldStatus("REJECTED", "APPROVED")).toBe(true);
      expect(canTransitionBoldStatus("FAILED", "APPROVED")).toBe(true);
      expect(canTransitionBoldStatus("REJECTED", "PROCESSING")).toBe(true);
      expect(canTransitionBoldStatus("FAILED", "PROCESSING")).toBe(true);
      expect(canTransitionBoldStatus("APPROVED", "VOIDED")).toBe(true);
      expect(canTransitionBoldStatus("APPROVED", "REJECTED")).toBe(false);
      expect(canTransitionBoldStatus("APPROVED", "FAILED")).toBe(false);
      expect(canTransitionBoldStatus("VOIDED", "APPROVED")).toBe(false);
    });
  });
});
