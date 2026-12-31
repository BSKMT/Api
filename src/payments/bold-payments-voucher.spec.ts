import type { Model } from "mongoose";
import type { TransactionDocument } from "./schemas/transaction.schema";
import {
  extractBoldVoucherAmount,
  fetchBoldPaymentVoucher,
  isBoldVoucherMismatch,
  redactBoldSecrets,
} from "./bold.helpers";
import { applyBoldVoucherBody } from "./payments-sync.helpers";
import {
  makeBoldConfigService,
  makeBoldKvMock,
  makeBoldLoggerMock,
} from "./bold-payments.test-helpers";

describe("Active Bold Voucher Sync (GET /v2/payment-voucher/{order_id})", () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it("reads top-level total from official Bold voucher response and approves transaction", async () => {
    const cfg = makeBoldConfigService();
    const logger = makeBoldLoggerMock();
    const linkPaymentByPurpose = jest.fn().mockResolvedValue(true);
    const processAlegraInvoicing = jest.fn().mockResolvedValue(undefined);
    const { kvCache } = makeBoldKvMock();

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
    const logger = makeBoldLoggerMock();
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
    const cfg = makeBoldConfigService();
    const logger = makeBoldLoggerMock();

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
