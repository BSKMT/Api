import type { Model } from "mongoose";
import type { TransactionDocument } from "./schemas/transaction.schema";
import type { AlegraService } from "../alegra/alegra.service";
import { applyBoldVoucherBody } from "./payments-sync.helpers";
import {
  getTransactionStatusHelper,
  handleWebhookHelper,
  type PaymentStatusDeps,
} from "./payments-status.helpers";
import { reconcilePaymentsAndInvoicingHelper } from "./payments-reconcile.helpers";
import {
  makeBoldConfigService,
  makeBoldKvMock,
  makeBoldLoggerMock,
  signBoldBody,
} from "./bold-payments.test-helpers";

describe("Bold Payments Retry Transitions & Reconciliation", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("transitions REJECTED -> APPROVED on Bold checkout retry with new payment_id, overwrites boldPaymentId, and invoices", async () => {
    const cfg = makeBoldConfigService();
    const logger = makeBoldLoggerMock();
    const { kvCache, store } = makeBoldKvMock();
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
    expect(store.has(`pay:status:user-javier:${txDoc.reference}`)).toBe(false);
  });

  it("does NOT cache REJECTED in KV and still invoices approved payments even if order linking fails", async () => {
    const cfg = makeBoldConfigService();
    const logger = makeBoldLoggerMock();
    const { kvCache, store } = makeBoldKvMock();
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
      lastBoldSyncAt: new Date(),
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
    const logger = makeBoldLoggerMock();
    const { kvCache } = makeBoldKvMock();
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
