import { Logger } from "@nestjs/common";
import type { Model } from "mongoose";
import type { UsersService } from "../users/users.service";
import type { NotificationsService } from "../notifications/notifications.service";
import type { AlegraInvoiceDocument } from "./schemas/alegra-invoice.schema";
import {
  executeEmailInvoice,
  executeGetInvoicePdfDetails,
} from "./alegra-api.helpers";
import {
  claimInvoiceProcessingLock,
  executeRetryFailedInvoice,
  executeRetryFailedInvoiceDetailed,
  saveApprovedInvoice,
} from "./alegra-payment.helpers";
import { queryInvoicePdfUrlByTransaction } from "./alegra-query.helpers";
import { AlegraService } from "./alegra.service";
import { createConfigMock, createKvMock } from "./alegra.test-helpers";

describe("Alegra email dispatch, PDF reconciliation & atomic idempotency", () => {
  const logger = new Logger("AlegraSpec");

  beforeEach(() => {
    jest.restoreAllMocks();
  });

  it("sends required { emails: [email] } payload to POST /invoices/{id}/email", async () => {
    const makeRequest = jest.fn(() => Promise.resolve({ message: "sent" }));
    const sent = await executeEmailInvoice(
      makeRequest as never,
      "29",
      "pilot@bskmt.com",
      logger,
    );
    expect(sent).toBe(true);
    expect(makeRequest).toHaveBeenCalledWith("POST", "/invoices/29/email", {
      emails: ["pilot@bskmt.com"],
    });

    const skipped = await executeEmailInvoice(
      makeRequest as never,
      "29",
      "",
      logger,
    );
    expect(skipped).toBe(false);
  });

  it("rejects untrusted PDF hosts and reconciles missing CUFE on read-through", async () => {
    const badReq = jest.fn(() =>
      Promise.resolve({
        id: "29",
        pdf: "https://evil.example/fake.pdf",
      }),
    );
    expect(
      await executeGetInvoicePdfDetails(badReq as never, "29", logger),
    ).toBeNull();

    const updateOne = jest.fn(() => Promise.resolve({ modifiedCount: 1 }));
    const invoiceModel = {
      findOne: jest.fn(() =>
        Promise.resolve({
          _id: "doc1",
          alegraInvoiceId: "28",
          alegraInvoiceNumber: null,
          cufe: null,
          stamped: false,
          stampStatus: "PENDING",
          status: "PAID",
        }),
      ),
      updateOne,
    } as unknown as Model<AlegraInvoiceDocument>;

    const pdfUrl = await queryInvoicePdfUrlByTransaction(
      invoiceModel,
      () =>
        Promise.resolve({
          pdfUrl: "https://cdn3.alegra.com/invoices/pdf/FEV22.pdf",
          invoiceNumber: "FEV22",
          cufe: "abc123cufe",
          stampStatus: "STAMPED_AND_ACCEPTED",
          status: "closed",
          balance: 0,
        }),
      "u1",
      "MEMC-EVT-1234",
      "event",
    );
    expect(pdfUrl).toBe("https://cdn3.alegra.com/invoices/pdf/FEV22.pdf");
    expect(updateOne).toHaveBeenCalledTimes(1);
    const reconcileArgs = updateOne.mock.calls[0] as unknown[];
    expect(reconcileArgs[0]).toEqual({ _id: "doc1" });
    const reconcileSet = (reconcileArgs[1] as { $set: Record<string, unknown> })
      .$set;
    expect(reconcileSet.alegraInvoiceNumber).toBe("FEV22");
    expect(reconcileSet.cufe).toBe("abc123cufe");
    expect(reconcileSet.stamped).toBe(true);
    expect(reconcileSet.stampStatus).toBe("STAMPED_AND_ACCEPTED");
    expect(reconcileSet.stampedAt).toBeInstanceOf(Date);
  });

  it("prevents concurrent duplicate invoicing via atomic claim lock and preserves honest stamp status", async () => {
    const findOneAndUpdateMock = jest.fn(() => Promise.resolve(null));
    const findOneMock = jest.fn(() => Promise.resolve(null));
    const createMock = jest
      .fn()
      .mockResolvedValueOnce({ _id: "1" })
      .mockRejectedValueOnce({ code: 11000 });
    const invoiceModel = {
      findOneAndUpdate: findOneAndUpdateMock,
      findOne: findOneMock,
      create: createMock,
    } as unknown as Model<AlegraInvoiceDocument>;

    const ctx = {
      userId: "u1",
      transactionReference: "SHOP-RACE-0001",
      purpose: "shop",
      amount: 50_000,
      description: "Test",
    };

    expect(await claimInvoiceProcessingLock(invoiceModel, ctx, logger)).toBe(
      true,
    );
    expect(await claimInvoiceProcessingLock(invoiceModel, ctx, logger)).toBe(
      false,
    );

    const notif = {
      create: jest.fn(() => Promise.resolve(null)),
    } as unknown as NotificationsService;
    await saveApprovedInvoice(invoiceModel, notif, logger, {
      context: ctx,
      invoiceData: {
        invoiceId: "30",
        invoiceNumber: null,
        cufe: null,
        stampStatus: null,
      },
      contactId: "8",
      paymentId: null,
      emailed: false,
    });

    const lastCall = findOneAndUpdateMock.mock.calls.at(-1) as unknown[];
    expect(lastCall[0]).toEqual({
      transactionReference: "SHOP-RACE-0001",
      purpose: "shop",
    });
    expect((lastCall[1] as { $set: Record<string, unknown> }).$set).toEqual(
      expect.objectContaining({
        stamped: false,
        stampStatus: "PENDING",
        status: "CREATED",
      }),
    );
  });

  it("preserves paymentMethod and itemsSnapshot during retryFailedInvoice and skips zero-amount payments", async () => {
    const processPaymentFn = jest.fn(() => Promise.resolve());
    const findOneMock = jest.fn(() =>
      Promise.resolve({
        userId: "u1",
        transactionReference: "SHOP-RETRY-001",
        purpose: "shop",
        status: "FAILED",
        alegraInvoiceId: "0",
        amount: 120_000,
        description: "Pedido Retry",
        paymentMethod: "NEQUI",
        itemsSnapshot: [{ name: "Guantes", price: 120_000, quantity: 1 }],
      }),
    );
    const invoiceModel = {
      findOne: findOneMock,
    } as unknown as Model<AlegraInvoiceDocument>;

    const ok = await executeRetryFailedInvoice(
      invoiceModel,
      processPaymentFn,
      "SHOP-RETRY-001",
      "shop",
      logger,
    );
    expect(ok).toBe(true);
    expect(processPaymentFn).toHaveBeenCalledWith(
      expect.objectContaining({
        paymentMethod: "NEQUI",
        items: [{ name: "Guantes", price: 120_000, quantity: 1 }],
      }),
    );

    const service = new AlegraService(
      invoiceModel,
      createConfigMock({
        ALEGRA_ENABLED: true,
        ALEGRA_EMAIL: "billing@bskmt.com",
        ALEGRA_TOKEN: "token",
      }),
      {} as UsersService,
      {} as NotificationsService,
      createKvMock(),
    );
    findOneMock.mockClear();
    await service.processApprovedPayment({
      userId: "u1",
      transactionReference: "FREE-0001",
      purpose: "event",
      amount: 0,
      description: "Rodada Gratuita",
    });
    expect(findOneMock).not.toHaveBeenCalled();

    const detailedFindOne = jest
      .fn()
      .mockResolvedValueOnce({
        userId: "u1",
        transactionReference: "SHOP-QUOTA-402",
        purpose: "shop",
        status: "FAILED",
        alegraInvoiceId: "0",
        amount: 1200,
        description: "Pedido Cuota",
      })
      .mockResolvedValueOnce({
        userId: "u1",
        transactionReference: "SHOP-QUOTA-402",
        purpose: "shop",
        status: "FAILED",
        alegraInvoiceId: "0",
        errorMessage: "ALEGRA_HTTP_402_PLAN_LIMIT",
      });
    const detailedOutcome = await executeRetryFailedInvoiceDetailed(
      { findOne: detailedFindOne } as unknown as Model<AlegraInvoiceDocument>,
      jest.fn(() => Promise.resolve()),
      "SHOP-QUOTA-402",
      "shop",
      logger,
    );
    expect(detailedOutcome).toEqual({
      status: "failed",
      errorMessage: "ALEGRA_HTTP_402_PLAN_LIMIT",
    });
  });
});
