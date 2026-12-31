import { BadRequestException } from "@nestjs/common";
import type { Model } from "mongoose";
import type { SecurityAuditService } from "../common/audit/security-audit.service";
import type { TransactionDocument } from "./schemas/transaction.schema";
import type { AlegraService } from "../alegra/alegra.service";
import type { MembershipTransactionDocument } from "../membership/schemas/membership-transaction.schema";
import type { UsersService } from "../users/users.service";
import type { NotificationsService } from "../notifications/notifications.service";
import { parseBoldWebhookPayload } from "./bold.helpers";
import {
  getTransactionStatusHelper,
  handleWebhookHelper,
  type PaymentStatusDeps,
} from "./payments-status.helpers";
import { retryInvoiceHelper } from "./payments-management.helpers";
import { PaymentsService } from "./payments.service";
import { processVerifiedMembershipWebhookHelper } from "../membership/membership-webhook.helpers";
import {
  makeBoldConfigService,
  makeBoldKvMock,
  makeBoldLoggerMock,
  signBoldBody,
} from "./bold-payments.test-helpers";

describe("KV Cache Integrity, VOID_APPROVED Handling & Cross-Collection Delegation", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("preserves full receipt fields in KV cache and invalidates KV on APPROVED -> VOIDED webhook", async () => {
    const cfg = makeBoldConfigService();
    const logger = makeBoldLoggerMock();
    const { kvCache, store } = makeBoldKvMock();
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

    const first = await getTransactionStatusHelper(
      deps,
      "user-99",
      txDoc.reference,
    );
    expect(first.amount).toBe(120000);
    expect(first.description).toBe("Chaqueta BSK Touring");
    expect(store.has(`pay:status:user-99:${txDoc.reference}`)).toBe(true);

    const second = await getTransactionStatusHelper(
      deps,
      "user-99",
      txDoc.reference,
    );
    expect(second.amount).toBe(120000);
    expect(second.description).toBe("Chaqueta BSK Touring");
    expect(second.purpose).toBe("shop");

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
    const cfg = makeBoldConfigService();
    const logger = makeBoldLoggerMock();
    const { kvCache } = makeBoldKvMock();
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
    const cfg = makeBoldConfigService();
    const { kvCache } = makeBoldKvMock();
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
    const cfg = makeBoldConfigService();
    const logger = makeBoldLoggerMock();
    const { kvCache } = makeBoldKvMock();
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
