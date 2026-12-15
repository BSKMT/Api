import * as crypto from "node:crypto";
import { BadRequestException, Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import type { Model } from "mongoose";
import type { EnvironmentConfig } from "../config/config.interface";
import type { KvCacheService } from "../kv/kv-cache.service";
import type { SecurityAuditService } from "../common/audit/security-audit.service";
import type { TransactionDocument } from "./schemas/transaction.schema";
import { validateConfig } from "../config/config.validation";
import {
  BOLD_API_BASE_URL,
  buildBoldCheckoutConfig,
  canTransitionBoldStatus,
  extractBoldVoucherAmount,
  fetchBoldPaymentVoucher,
  generateBoldIntegritySignatureShared,
  isBoldVoucherMismatch,
  mapBoldWebhookStatus,
  normalizeBoldAmount,
  parseBoldWebhookJson,
  parseBoldWebhookPayload,
  redactBoldSecrets,
  sanitizeBoldDescription,
  verifyBoldWebhookSignatureShared,
} from "./bold.helpers";
import { applyBoldVoucherBody } from "./payments-sync.helpers";
import {
  getTransactionStatusHelper,
  handleWebhookHelper,
  type PaymentStatusDeps,
} from "./payments-status.helpers";
import { reconcilePaymentsAndInvoicingHelper } from "./payments-reconcile.helpers";
import { retryInvoiceHelper } from "./payments-management.helpers";
import type { AlegraService } from "../alegra/alegra.service";
import { PaymentsService } from "./payments.service";
import { processVerifiedMembershipWebhookHelper } from "../membership/membership-webhook.helpers";
import type { MembershipTransactionDocument } from "../membership/schemas/membership-transaction.schema";
import type { UsersService } from "../users/users.service";
import type { NotificationsService } from "../notifications/notifications.service";

function makeConfigService(
  overrides: Record<string, string | undefined> = {},
): ConfigService<EnvironmentConfig> {
  const values: Record<string, string | undefined> = {
    BOLD_IDENTITY_KEY: "test_identity_key_123456",
    BOLD_PUBLIC_KEY: "test_public_key_123456",
    BOLD_SECRET_KEY: "test_secret_key_super_secret",
    BOLD_ENVIRONMENT: "production",
    NODE_ENV: "production",
    ...overrides,
  };
  return {
    get: jest.fn((key: string) => values[key]),
  } as unknown as ConfigService<EnvironmentConfig>;
}

function signBoldBody(rawBody: Buffer, secretKey: string): string {
  return crypto
    .createHmac("sha256", secretKey)
    .update(rawBody.toString("base64"))
    .digest("hex");
}

function makeKvMock() {
  const store = new Map<string, unknown>();
  return {
    store,
    kvCache: {
      get: jest.fn((key: string) => Promise.resolve(store.get(key) ?? null)),
      set: jest.fn((key: string, val: unknown) => {
        store.set(key, val);
        return Promise.resolve();
      }),
      delete: jest.fn((key: string) => {
        store.delete(key);
        return Promise.resolve();
      }),
    } as unknown as KvCacheService,
  };
}

function makeLoggerMock(): Logger {
  return {
    log: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  } as unknown as Logger;
}

describe("Bold Payment Gateway Protocol & Security", () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  describe("Checkout Config, Integrity Signature & Input Sanitization", () => {
    it("generates exact SHA-256 integrity signature and uses unified payments.api.bold.co host even in sandbox", () => {
      const cfg = makeConfigService({ BOLD_ENVIRONMENT: "sandbox" });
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
      const cfg = makeConfigService({ BOLD_IDENTITY_KEY: "" });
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
      const cfg = makeConfigService();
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
      const cfg = makeConfigService();
      const logger = makeLoggerMock();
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
      const cfg = makeConfigService({
        BOLD_ENVIRONMENT: "production",
        NODE_ENV: "production",
      });
      const logger = makeLoggerMock();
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
      const cfg = makeConfigService({
        BOLD_ENVIRONMENT: "sandbox",
        NODE_ENV: "development",
      });
      const logger = makeLoggerMock();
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

    it("transitions REJECTED -> APPROVED on Bold checkout retry with new payment_id, overwrites boldPaymentId, and invoices", async () => {
      const cfg = makeConfigService();
      const logger = makeLoggerMock();
      const { kvCache, store } = makeKvMock();
      const linkPaymentByPurpose = jest.fn().mockResolvedValue(true);
      const processAlegraInvoicing = jest.fn().mockResolvedValue(undefined);

      const txDoc = {
        _id: "tx-retry-1",
        userId: "user-javier",
        reference: "SHOP-retry-1796911630549-dd844cf4",
        amount: 1500,
        description: "Compra Tienda BSK - ORD-RETRY-1",
        tier: "shop",
        purpose: "shop",
        relatedReference: "ORD-RETRY-1",
        status: "REJECTED",
        boldPaymentId: "T8XRZBZJKOA",
        paymentMethod: "PSE",
        benefitGranted: false,
        webhookEvents: [
          {
            type: "SALE_REJECTED",
            notificationId: "notif-rej-1",
            paymentId: "T8XRZBZJKOA",
            receivedAt: new Date("2026-12-10T14:08:46Z"),
            data: {},
          },
        ],
      } as unknown as TransactionDocument;

      const findOneAndUpdate = jest.fn().mockResolvedValue({ ...txDoc });
      const transactionModel = {
        findOne: jest.fn().mockResolvedValue(txDoc),
        findOneAndUpdate,
        updateOne: jest.fn().mockResolvedValue({ modifiedCount: 1 }),
      } as unknown as Model<TransactionDocument>;

      const deps: PaymentStatusDeps = {
        transactionModel,
        configService: cfg,
        kvCache,
        logger,
        linkPaymentByPurpose,
        processAlegraInvoicing,
      };

      const approvedEvent = {
        id: "notif-app-2",
        type: "SALE_APPROVED",
        data: {
          payment_id: "TESLNH7IWQZ",
          payment_method: "PSE",
          payer_email: "buyer@example.com",
          metadata: { reference: txDoc.reference },
          amount: { total: 1500, currency: "COP" },
        },
      };
      const rawBody = Buffer.from(JSON.stringify(approvedEvent), "utf8");
      const sig = signBoldBody(rawBody, "test_secret_key_super_secret");

      await handleWebhookHelper(deps, rawBody, sig);

      expect(txDoc.status).toBe("APPROVED");
      expect(txDoc.boldPaymentId).toBe("TESLNH7IWQZ");
      expect(linkPaymentByPurpose).toHaveBeenCalledWith(txDoc);
      expect(processAlegraInvoicing).toHaveBeenCalledWith(txDoc);
      expect(store.has(`pay:status:user-javier:${txDoc.reference}`)).toBe(
        false,
      );
    });

    it("does NOT cache REJECTED in KV and still invoices approved payments even if order linking fails", async () => {
      const cfg = makeConfigService();
      const logger = makeLoggerMock();
      const { kvCache, store } = makeKvMock();
      const linkPaymentByPurpose = jest.fn().mockResolvedValue(false);
      const processAlegraInvoicing = jest.fn().mockResolvedValue(undefined);

      const txDoc = {
        _id: "tx-rejected-sync",
        userId: "user-2",
        reference: "SHOP-user2-1796911630549-11223344",
        amount: 25000,
        description: "Compra Tienda BSK",
        tier: "shop",
        purpose: "shop",
        status: "REJECTED",
        boldPaymentId: "OLD_REJ_ID",
        benefitGranted: false,
        lastBoldSyncAt: new Date(), // rate-limited for initial status check
        webhookEvents: [],
      } as unknown as TransactionDocument;

      const transactionModel = {
        findOne: jest.fn().mockResolvedValue(txDoc),
        findOneAndUpdate: jest.fn().mockResolvedValue({ ...txDoc }),
        updateOne: jest.fn().mockResolvedValue({ modifiedCount: 1 }),
      } as unknown as Model<TransactionDocument>;

      const deps: PaymentStatusDeps = {
        transactionModel,
        configService: cfg,
        kvCache,
        logger,
        linkPaymentByPurpose,
        processAlegraInvoicing,
      };

      await getTransactionStatusHelper(deps, "user-2", txDoc.reference);
      expect(store.has(`pay:status:user-2:${txDoc.reference}`)).toBe(false);

      // Even if linking returns false, real approved money must still trigger DIAN invoicing
      await applyBoldVoucherBody(
        {
          configService: cfg,
          transactionModel,
          logger,
          kvCache,
          linkPaymentByPurpose,
          processAlegraInvoicing,
        },
        txDoc,
        {
          transaction_id: "NEW_APPROVED_ID",
          total: 25000,
          reference_id: txDoc.reference,
          payment_method: "PSE",
          payment_status: "APPROVED",
        },
      );

      expect(txDoc.status).toBe("APPROVED");
      expect(txDoc.boldPaymentId).toBe("NEW_APPROVED_ID");
      expect(linkPaymentByPurpose).toHaveBeenCalledWith(txDoc);
      expect(processAlegraInvoicing).toHaveBeenCalledWith(txDoc);
    });

    it("reconciles dropped SALE_APPROVED webhooks and missing Alegra invoices globally", async () => {
      const logger = makeLoggerMock();
      const { kvCache } = makeKvMock();
      const linkPaymentByPurpose = jest.fn().mockResolvedValue(true);
      const processAlegraInvoicing = jest.fn().mockResolvedValue(undefined);

      const droppedTx = {
        _id: "tx-dropped-1",
        userId: "user-dropped",
        reference: "SHOP-dropped-1",
        amount: 1500,
        purpose: "shop",
        relatedReference: "ORD-DROPPED-1",
        status: "REJECTED",
        benefitGranted: false,
        webhookEvents: [
          {
            type: "SALE_REJECTED",
            notificationId: "n1",
            paymentId: "P1",
            data: {},
          },
          {
            type: "SALE_APPROVED",
            notificationId: "n2",
            paymentId: "P2",
            data: {
              id: "n2",
              type: "SALE_APPROVED",
              data: {
                payment_id: "P2",
                payment_method: "PSE",
                payer_email: "buyer@example.com",
                metadata: { reference: "SHOP-dropped-1" },
                amount: { total: 1500, currency: "COP" },
              },
            },
          },
        ],
      } as unknown as TransactionDocument;

      const missingInvTx = {
        _id: "tx-no-inv-1",
        userId: "user-paid",
        reference: "SHOP-no-inv-1",
        amount: 50000,
        purpose: "shop",
        status: "APPROVED",
        benefitGranted: true,
        webhookEvents: [],
      } as unknown as TransactionDocument;

      const makeChain = (rows: TransactionDocument[]) => ({
        sort: jest.fn().mockReturnValue({
          limit: jest.fn().mockResolvedValue(rows),
        }),
      });

      const transactionModel = {
        find: jest
          .fn()
          .mockReturnValueOnce(makeChain([droppedTx]))
          .mockReturnValueOnce(makeChain([]))
          .mockReturnValueOnce(makeChain([missingInvTx])),
        findOneAndUpdate: jest.fn().mockResolvedValue({
          ...droppedTx,
          status: "APPROVED",
          boldPaymentId: "P2",
        }),
        updateOne: jest.fn().mockResolvedValue({ modifiedCount: 1 }),
      } as unknown as Model<TransactionDocument>;

      const alegraService = {
        isAlegraEnabled: jest.fn().mockReturnValue(true),
        getInvoiceRecordsByReferences: jest.fn().mockResolvedValue([]),
      } as unknown as AlegraService;

      const result = await reconcilePaymentsAndInvoicingHelper({
        transactionModel,
        alegraService,
        kvCache,
        logger,
        linkPaymentByPurpose,
        processAlegraInvoicing,
      });

      expect(result.recoveredWebhooks).toBe(1);
      expect(result.invoicedMissing).toBe(1);
      expect(linkPaymentByPurpose).toHaveBeenCalledTimes(1);
      expect(processAlegraInvoicing).toHaveBeenCalledTimes(2);
    });
  });

  describe("Active Bold Voucher Sync (GET /v2/payment-voucher/{order_id})", () => {
    it("reads top-level total from official Bold voucher response and approves transaction", async () => {
      const cfg = makeConfigService();
      const logger = makeLoggerMock();
      const linkPaymentByPurpose = jest.fn().mockResolvedValue(true);
      const processAlegraInvoicing = jest.fn().mockResolvedValue(undefined);
      const { kvCache } = makeKvMock();

      const officialVoucherBody = {
        link_id: "BTN_8NSUASQINB",
        transaction_id: "CNPVI70CQC0EY",
        total: 59900,
        subtotal: 50336,
        description: "Compra Tienda BSK",
        reference_id: "SHOP-12345678-1761060600000-aabbccdd",
        payment_method: "CREDIT_CARD",
        payer_email: "pilot@bskmt.com",
        payment_status: "APPROVED",
      };

      expect(extractBoldVoucherAmount(officialVoucherBody)).toBe(59900);
      expect(
        isBoldVoucherMismatch(
          logger,
          "SHOP-12345678-1761060600000-aabbccdd",
          59900,
          officialVoucherBody,
        ),
      ).toBe(false);

      const tx = {
        _id: "tx-id-1",
        userId: "user-1",
        reference: "SHOP-12345678-1761060600000-aabbccdd",
        amount: 59900,
        status: "PROCESSING",
        benefitGranted: false,
        save: jest.fn().mockResolvedValue(undefined),
      } as unknown as TransactionDocument;

      const transactionModel = {
        findOneAndUpdate: jest.fn().mockResolvedValue({ ...tx }),
        updateOne: jest.fn().mockResolvedValue({ modifiedCount: 1 }),
      } as unknown as Model<TransactionDocument>;

      await applyBoldVoucherBody(
        {
          configService: cfg,
          transactionModel,
          logger,
          kvCache,
          linkPaymentByPurpose,
          processAlegraInvoicing,
        },
        tx,
        officialVoucherBody,
      );

      expect(tx.status).toBe("APPROVED");
      expect(tx.boldPaymentId).toBe("CNPVI70CQC0EY");
      expect(tx.paymentMethod).toBe("CREDIT_CARD");
      expect(linkPaymentByPurpose).toHaveBeenCalledWith(tx);
      expect(processAlegraInvoicing).toHaveBeenCalledWith(tx);
    });

    it("blocks voucher approval on amount, currency, or reference_id mismatch", () => {
      const logger = makeLoggerMock();
      expect(
        isBoldVoucherMismatch(logger, "ORD-1", 50000, {
          total: 49000,
          reference_id: "ORD-1",
        }),
      ).toBe(true);
      expect(
        isBoldVoucherMismatch(logger, "ORD-1", 50000, {
          total: 50000,
          currency: "USD",
          reference_id: "ORD-1",
        }),
      ).toBe(true);
      expect(
        isBoldVoucherMismatch(logger, "ORD-1", 50000, {
          total: 50000,
          reference_id: "ORD-DIFFERENT",
        }),
      ).toBe(true);
    });

    it("blocks 3xx redirects, enforces 1 MiB response cap, and redacts identity key in errors", async () => {
      const cfg = makeConfigService();
      const logger = makeLoggerMock();

      global.fetch = jest.fn().mockResolvedValue({
        status: 302,
        ok: false,
        headers: new Headers({ location: "https://attacker.example/steal" }),
      });

      const redirectRes = await fetchBoldPaymentVoucher(cfg, logger, "ORD-123");
      expect(redirectRes.ok).toBe(false);
      expect(redirectRes.reason).toBe("redirect_blocked");

      global.fetch = jest.fn().mockResolvedValue({
        status: 200,
        ok: true,
        headers: new Headers({ "content-length": String(2 * 1024 * 1024) }),
        text: jest.fn().mockResolvedValue("{}"),
      });

      const oversizeRes = await fetchBoldPaymentVoucher(cfg, logger, "ORD-123");
      expect(oversizeRes.ok).toBe(false);
      expect(oversizeRes.reason).toBe("response_too_large");

      global.fetch = jest
        .fn()
        .mockRejectedValue(
          new Error("Network error with x-api-key test_identity_key_123456"),
        );

      const errorRes = await fetchBoldPaymentVoucher(cfg, logger, "ORD-123");
      expect(errorRes.ok).toBe(false);
      expect(errorRes.reason).not.toContain("test_identity_key_123456");
      expect(
        redactBoldSecrets("Header x-api-key SECRET12345", ["SECRET12345"]),
      ).not.toContain("SECRET12345");
    });
  });

  describe("KV Cache Integrity, VOID_APPROVED Handling & Cross-Collection Delegation", () => {
    it("preserves full receipt fields in KV cache and invalidates KV on APPROVED -> VOIDED webhook", async () => {
      const cfg = makeConfigService();
      const logger = makeLoggerMock();
      const { kvCache, store } = makeKvMock();
      const recordEvent = jest.fn().mockResolvedValue(null);
      const auditService = { recordEvent } as unknown as SecurityAuditService;

      const txDoc = {
        _id: "tx-void-1",
        userId: "user-99",
        reference: "SHOP-user99-1761060600000-11223344",
        amount: 120000,
        description: "Chaqueta BSK Touring",
        tier: "shop",
        purpose: "shop",
        status: "APPROVED",
        boldPaymentId: "BOLD-PAY-1",
        paymentMethod: "PSE",
        createdAt: new Date("2026-11-20T10:00:00Z"),
        updatedAt: new Date("2026-11-20T10:01:00Z"),
        benefitGranted: true,
        webhookEvents: [],
        save: jest.fn().mockResolvedValue(undefined),
      } as unknown as TransactionDocument;

      const transactionModel = {
        findOne: jest.fn().mockResolvedValue(txDoc),
        findOneAndUpdate: jest.fn().mockResolvedValue({ ...txDoc }),
        updateOne: jest.fn().mockResolvedValue({ modifiedCount: 0 }),
      } as unknown as Model<TransactionDocument>;

      const deps: PaymentStatusDeps = {
        transactionModel,
        configService: cfg,
        kvCache,
        logger,
        auditService,
        linkPaymentByPurpose: jest.fn().mockResolvedValue(true),
        processAlegraInvoicing: jest.fn().mockResolvedValue(undefined),
      };

      // 1st call populates KV with full receipt (never amount: 0)
      const first = await getTransactionStatusHelper(
        deps,
        "user-99",
        txDoc.reference,
      );
      expect(first.amount).toBe(120000);
      expect(first.description).toBe("Chaqueta BSK Touring");
      expect(store.has(`pay:status:user-99:${txDoc.reference}`)).toBe(true);

      // 2nd call hits KV and STILL returns real amount & description
      const second = await getTransactionStatusHelper(
        deps,
        "user-99",
        txDoc.reference,
      );
      expect(second.amount).toBe(120000);
      expect(second.description).toBe("Chaqueta BSK Touring");
      expect(second.purpose).toBe("shop");

      // VOID_APPROVED webhook transitions APPROVED -> VOIDED and invalidates KV
      const voidEvent = {
        id: "notif-void-1",
        type: "VOID_APPROVED",
        data: {
          payment_id: "BOLD-PAY-1",
          metadata: { reference: txDoc.reference },
          amount: { total: 120000, currency: "COP" },
        },
      };
      const rawBody = Buffer.from(JSON.stringify(voidEvent), "utf8");
      const sig = signBoldBody(rawBody, "test_secret_key_super_secret");

      await handleWebhookHelper(deps, rawBody, sig);

      expect(txDoc.status).toBe("VOIDED");
      expect(store.has(`pay:status:user-99:${txDoc.reference}`)).toBe(false);
      expect(recordEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          eventType: "BOLD_APPROVED_PAYMENT_VOIDED",
          severity: "CRITICAL",
        }),
      );
    });

    it("delegates membership webhooks and status queries when reference is not in transactions", async () => {
      const cfg = makeConfigService();
      const logger = makeLoggerMock();
      const { kvCache } = makeKvMock();
      const delegateMembershipWebhook = jest.fn().mockResolvedValue(true);
      const getMembershipPayment = jest.fn().mockResolvedValue({
        reference: "MEM-user99-1-1761060600000",
        purpose: "membership",
        status: "PENDING",
        amount: 3250000,
      });

      const transactionModel = {
        findOne: jest.fn().mockResolvedValue(null),
      } as unknown as Model<TransactionDocument>;

      const deps: PaymentStatusDeps = {
        transactionModel,
        configService: cfg,
        kvCache,
        logger,
        linkPaymentByPurpose: jest.fn().mockResolvedValue(true),
        processAlegraInvoicing: jest.fn().mockResolvedValue(undefined),
        delegateMembershipWebhook,
        getMembershipPayment,
      };

      const memEvent = {
        id: "notif-mem-1",
        type: "SALE_APPROVED",
        data: {
          payment_id: "BOLD-MEM-1",
          metadata: { reference: "MEM-user99-1-1761060600000" },
          amount: { total: 3250000, currency: "COP" },
        },
      };
      const rawBody = Buffer.from(JSON.stringify(memEvent), "utf8");
      const sig = signBoldBody(rawBody, "test_secret_key_super_secret");

      await handleWebhookHelper(deps, rawBody, sig);
      expect(delegateMembershipWebhook).toHaveBeenCalledWith(
        memEvent,
        parseBoldWebhookPayload(memEvent),
      );

      const statusRes = await getTransactionStatusHelper(
        deps,
        "user-99",
        "MEM-user99-1-1761060600000",
      );
      expect(getMembershipPayment).toHaveBeenCalledWith(
        "user-99",
        "MEM-user99-1-1761060600000",
      );
      expect(statusRes.purpose).toBe("membership");
    });

    it("returns failedIds only for transient errors in handleWebhookBatch", async () => {
      const cfg = makeConfigService();
      const { kvCache } = makeKvMock();
      const transactionModel = {
        findOne: jest
          .fn()
          .mockRejectedValueOnce(new Error("MongoServerSelectionError")),
      } as unknown as Model<TransactionDocument>;

      const service = new PaymentsService(
        transactionModel,
        cfg,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        kvCache,
        {} as never,
      );

      const validPayload = JSON.stringify({
        id: "evt-db-fail",
        type: "SALE_APPROVED",
        data: { metadata: { reference: "SHOP-db-fail" } },
      });
      const validSig = signBoldBody(
        Buffer.from(validPayload, "utf8"),
        "test_secret_key_super_secret",
      );

      const batchRes = await service.handleWebhookBatch([
        {
          id: "msg-transient-db-err",
          body: { rawBody: validPayload, signature: validSig },
        },
        {
          id: "msg-bad-sig-poison",
          body: { rawBody: validPayload, signature: "0".repeat(64) },
        },
      ]);

      expect(batchRes.processed).toBe(0);
      expect(batchRes.failed).toBe(2);
      expect(batchRes.failedIds).toEqual(["msg-transient-db-err"]);
    });

    it("blocks membership auto-activation when Bold retry approves after reverted partial credit was exhausted", async () => {
      const cfg = makeConfigService();
      const logger = makeLoggerMock();
      const { kvCache } = makeKvMock();
      const recordEvent = jest.fn().mockResolvedValue(undefined);
      const auditService = { recordEvent } as unknown as SecurityAuditService;
      const processApprovedPayment = jest.fn().mockResolvedValue(undefined);
      const processApprovedAlegra = jest.fn().mockResolvedValue(true);
      const alegraService = {
        processApprovedPayment: processApprovedAlegra,
      } as unknown as AlegraService;
      const notifyCreate = jest.fn().mockResolvedValue(undefined);
      const notificationsService = {
        create: notifyCreate,
      } as unknown as NotificationsService;
      const usersService = {
        findById: jest.fn().mockResolvedValue({
          partialPaymentCredit: {
            type: "membership",
            amount: 500000,
            usedAmount: 500000,
          },
        }),
        incrementPartialPaymentCreditUsedAmount: jest.fn(),
      } as unknown as UsersService;

      const memTx = {
        _id: "mem-tx-credit-exhausted",
        userId: "user-credit-1",
        reference: "MEM-cred1-1-1761060600000",
        amount: 2750000,
        creditUsedAmount: 500000,
        creditReverted: true,
        paymentPlan: "annual",
        isRenewal: false,
        installmentNumber: 1,
        installmentTotal: 1,
        status: "REJECTED",
        benefitGranted: false,
        webhookEvents: [],
      } as unknown as MembershipTransactionDocument;

      const transactionModel = {
        findOne: jest.fn().mockResolvedValue(memTx),
        findOneAndUpdate: jest.fn().mockResolvedValue({ ...memTx }),
        updateOne: jest.fn().mockResolvedValue({ modifiedCount: 1 }),
      } as unknown as Model<MembershipTransactionDocument>;

      const event = {
        id: "notif-mem-retry-1",
        type: "SALE_APPROVED",
        data: {
          payment_id: "BOLD-RETRY-MEM-1",
          payment_method: "PSE",
          metadata: { reference: memTx.reference },
          amount: { total: 2750000, currency: "COP" },
        },
      };

      const handled = await processVerifiedMembershipWebhookHelper(
        {
          configService: cfg,
          transactionModel,
          usersService,
          notificationsService,
          alegraService,
          kvCache,
          auditService,
          logger,
          processApprovedPayment,
        },
        event,
        parseBoldWebhookPayload(event),
      );

      expect(handled).toBe(true);
      expect(memTx.status).toBe("APPROVED");
      expect(memTx.benefitGranted).toBe(true);
      expect(processApprovedPayment).not.toHaveBeenCalled();
      expect(recordEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          eventType: "MEMBERSHIP_BOLD_RETRY_CREDIT_EXHAUSTED",
          severity: "CRITICAL",
        }),
      );
      expect(notifyCreate).toHaveBeenCalledTimes(1);
      expect(processApprovedAlegra).toHaveBeenCalledWith(
        expect.objectContaining({
          transactionReference: memTx.reference,
          amount: 2750000,
          purpose: "membership",
        }),
      );
    });

    it("rejects malformed transaction references in retryInvoiceHelper", async () => {
      const findOne = jest.fn();
      const transactionModel = {
        findOne,
      } as unknown as Model<TransactionDocument>;
      const alegraService = {} as unknown as AlegraService;

      await expect(
        retryInvoiceHelper(
          { transactionModel, alegraService },
          "user-1",
          "../$ne",
        ),
      ).rejects.toThrow(BadRequestException);
      expect(findOne).not.toHaveBeenCalled();
    });
  });
});
