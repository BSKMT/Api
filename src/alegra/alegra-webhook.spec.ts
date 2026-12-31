import { Logger, UnauthorizedException } from "@nestjs/common";
import type { Model } from "mongoose";
import type { AlegraInvoiceDocument } from "./schemas/alegra-invoice.schema";
import { processInvoiceWebhookEvent } from "./alegra-webhook.helpers";
import { AlegraController } from "./alegra.controller";
import type { AlegraService } from "./alegra.service";
import { createConfigMock } from "./alegra.test-helpers";

describe("Alegra webhook authentication & reconciliation", () => {
  const logger = new Logger("AlegraWebhookSpec");

  beforeEach(() => {
    jest.restoreAllMocks();
  });

  it("enforces constant-time header authentication and handles void/rejection events", async () => {
    const alegraService = {
      handleWebhook: jest.fn(() => Promise.resolve()),
    } as unknown as AlegraService;
    const controller = new AlegraController(
      alegraService,
      createConfigMock({ ALEGRA_WEBHOOK_SECRET: "super-secret-token" }),
    );

    await expect(
      controller.handleWebhook({ subject: "edit-invoice" }, "wrong"),
    ).rejects.toThrow(UnauthorizedException);

    await expect(
      controller.handleWebhook(
        { subject: "edit-invoice" },
        undefined,
        "Bearer super-secret-token",
      ),
    ).resolves.toEqual({ received: true });

    const findOneAndUpdate = jest.fn(() =>
      Promise.resolve({ status: "CANCELLED" }),
    );
    const record = {
      transactionReference: "SHOP-9999",
      alegraInvoiceId: "29",
      status: "PAID",
      stamped: true,
      stampStatus: "STAMPED_AND_ACCEPTED",
    };
    const invoiceModel = {
      findOne: jest.fn(() => Promise.resolve(record)),
      findOneAndUpdate,
    } as unknown as Model<AlegraInvoiceDocument>;

    await processInvoiceWebhookEvent(
      invoiceModel,
      {
        subject: "edit-invoice",
        message: { invoice: { id: "29", status: "void" } },
      },
      "edit-invoice",
      logger,
    );
    expect(findOneAndUpdate).toHaveBeenCalledWith(
      { alegraInvoiceId: "29" },
      { $set: { status: "CANCELLED" } },
      { returnDocument: "after" },
    );

    // Stale edit-invoice webhook must never revert a CANCELLED invoice back to PAID
    findOneAndUpdate.mockClear();
    const cancelledModel = {
      findOne: jest.fn(() =>
        Promise.resolve({ ...record, status: "CANCELLED" }),
      ),
      findOneAndUpdate,
    } as unknown as Model<AlegraInvoiceDocument>;
    await processInvoiceWebhookEvent(
      cancelledModel,
      {
        subject: "edit-invoice",
        message: { invoice: { id: "29", status: "closed", balance: 0 } },
      },
      "edit-invoice",
      logger,
    );
    expect(findOneAndUpdate).not.toHaveBeenCalled();
  });
});
