import { Logger } from "@nestjs/common";
import {
  buildInvoiceItems,
  buildInvoicePayload,
  discoverDefaultItemId,
  discoverElectronicNumberTemplateId,
} from "./alegra-invoice.helpers";
import { executeCreateInvoiceDetailed } from "./alegra-api.helpers";
import { createConfigMock, createKvMock } from "./alegra.test-helpers";

describe("Alegra dynamic item, electronic template & total reconciliation", () => {
  const logger = new Logger("AlegraInvoiceSpec");

  beforeEach(() => {
    jest.restoreAllMocks();
  });

  it("skips inactive catalog items and picks active electronic non-expired numberTemplate", async () => {
    const cfg = createConfigMock({});
    const kv = createKvMock();
    const makeRequest = jest.fn((_m: string, path: string) => {
      if (path.startsWith("/items?query=")) {
        return Promise.resolve([
          { id: "23", name: "Inactive", status: "inactive" },
        ]);
      }
      if (path.startsWith("/items?limit=30")) {
        return Promise.resolve([
          { id: "23", name: "Old", status: "inactive" },
          {
            id: "77",
            name: "Ingreso BSKMT",
            reference: "BSKMT-GENERIC",
            status: "active",
          },
        ]);
      }
      if (path === "/number-templates") {
        return Promise.resolve([
          {
            id: "12",
            documentType: "invoice",
            isElectronic: true,
            status: "active",
            isDefault: false,
            endDate: "2022-01-01",
          },
          {
            id: "19",
            documentType: "invoice",
            isElectronic: true,
            status: "active",
            isDefault: true,
            prefix: "FEV",
            endDate: "2099-12-31",
          },
        ]);
      }
      return Promise.resolve(null);
    });

    const itemId = await discoverDefaultItemId(
      cfg,
      kv,
      makeRequest as never,
      logger,
    );
    expect(itemId).toBe("77");

    const templateId = await discoverElectronicNumberTemplateId(
      cfg,
      kv,
      makeRequest as never,
      logger,
    );
    expect(templateId).toBe("19");
  });

  it("falls back to consolidated line when shop items sum differs from paid amount", () => {
    const items = buildInvoiceItems(
      {
        userId: "u1",
        transactionReference: "SHOP-1234",
        purpose: "shop",
        amount: 85_000,
        description: "Compra Tienda BSK - ORD-1",
        items: [
          {
            name: "Chaqueta",
            reference: "chaqueta-bsk",
            price: 100_000,
            quantity: 1,
          },
        ],
      },
      "77",
    );
    expect(items).toHaveLength(1);
    expect(items[0].price).toBe(85_000);
    expect(items[0].reference).toBe("BSKMT-SHOP");

    const payload = buildInvoicePayload(
      {
        userId: "u1",
        transactionReference: "SHOP-1234",
        purpose: "shop",
        amount: 85_000,
        description: "Compra Tienda BSK",
        paymentMethod: "NEQUI",
      },
      "8",
      "77",
      "5",
      "19",
    );
    expect(payload.paymentMethod).toBe("DEBIT_TRANSFER");
    expect(payload.numberTemplate).toEqual({ id: "19" });
  });

  it("skips catalog item with invalid UNSPSC class productKey and evicts cache on 400 invalid productKey", async () => {
    const cfg = createConfigMock({});
    const kv = createKvMock();
    const makeRequest = jest.fn((_m: string, path: string) => {
      if (path.startsWith("/items?query=")) {
        return Promise.resolve([
          {
            id: "77",
            name: "Ingreso BSKMT",
            reference: "BSKMT-GENERIC",
            status: "active",
            productKey: "94121500",
          },
          {
            id: "48",
            name: "Gorra For All BSKMT",
            reference: "gorra-bsk",
            status: "active",
            productKey: "53102902",
          },
        ]);
      }
      return Promise.resolve(null);
    });

    const chosenId = await discoverDefaultItemId(
      cfg,
      kv,
      makeRequest as never,
      logger,
    );
    expect(chosenId).toBe("48");

    const detailedCfg = createConfigMock({
      ALEGRA_ITEM_ID: "77",
      ALEGRA_SELLER_ID: "5",
      ALEGRA_NUMBER_TEMPLATE_ID: "19",
    });
    await kv.set("alegra:default_item_id", "77", 86400, true);
    const makeDetailed = jest.fn(() =>
      Promise.resolve({
        ok: false,
        status: 400,
        data: null,
        errorText: JSON.stringify({
          message:
            "El campo código del producto/servicio seleccionado es inválido.",
        }),
      }),
    );
    const detailed = await executeCreateInvoiceDetailed(
      jest.fn(() => Promise.resolve(null)) as never,
      makeDetailed as never,
      detailedCfg,
      kv,
      {
        userId: "u1",
        transactionReference: "SHOP-BAD-KEY",
        purpose: "shop",
        amount: 1200,
        description: "Compra Test",
        paymentMethod: "NEQUI",
      },
      "26",
      logger,
    );
    expect(detailed).toEqual({
      data: null,
      errorCode: "ALEGRA_HTTP_400_INVALID_PRODUCT_KEY",
    });
    expect(await kv.get("alegra:default_item_id", true)).toBeNull();
  });
});
