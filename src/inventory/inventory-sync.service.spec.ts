import { BadRequestException, ConflictException } from "@nestjs/common";
import {
  buildAlegraReference,
  computeOnlineSellableStock,
  computeRemainingCapacity,
  extractAlegraWarehouseStocks,
} from "./inventory-stock.helpers";
import {
  buildInvoiceItems,
  buildInvoicePayload,
} from "../alegra/alegra-invoice.helpers";
import { createMockInventorySyncService } from "./inventory-sync.test-helpers";

describe("Inventory & Alegra Multi-Branch Helpers", () => {
  it("builds normalized Alegra references for products, events, and courses", () => {
    expect(
      buildAlegraReference("PRODUCT", "chaqueta-bsk-01", "SKU-CHQ-01"),
    ).toBe("SKU-CHQ-01");
    expect(buildAlegraReference("EVENT", "track-day-2026")).toBe(
      "evt-track-day-2026",
    );
    expect(buildAlegraReference("COURSE", "frenado-avanzado")).toBe(
      "crs-frenado-avanzado",
    );
  });

  it("extracts multi-warehouse stock accurately from Alegra items", () => {
    const { totalAvailable, byWarehouse } = extractAlegraWarehouseStocks({
      id: "48",
      name: "Gorra BSKMT",
      description: null,
      reference: "gorra-bskmt",
      price: [{ price: 75000 }],
      type: "product",
      status: "active",
      inventory: {
        unit: "unit",
        availableQuantity: 7,
        warehouses: [
          { id: "1", name: "Central", availableQuantity: "4" },
          { id: "2", name: "Norte", availableQuantity: 3 },
        ],
      },
    });
    expect(totalAvailable).toBe(7);
    expect(byWarehouse.get("1")).toBe(4);
    expect(byWarehouse.get("2")).toBe(3);
  });

  it("computes online sellable stock subtracting reservations and excluding non-online branches", () => {
    const total = computeOnlineSellableStock(
      [
        {
          branchId: "b1",
          branchCode: "CENTRAL",
          branchName: "Central",
          alegraWarehouseId: "1",
          stock: 5,
          reserved: 2,
          available: 3,
          minStock: 2,
          updatedAt: new Date(),
        },
        {
          branchId: "b2",
          branchCode: "POS_ONLY",
          branchName: "Solo POS",
          alegraWarehouseId: "2",
          stock: 4,
          reserved: 0,
          available: 4,
          minStock: 1,
          updatedAt: new Date(),
        },
      ],
      new Set(["b1"]),
    );
    expect(total).toBe(3);
  });

  it("computes event/course remaining capacity accounting for POS sales", () => {
    expect(computeRemainingCapacity(20, 12, 5)).toBe(3);
    expect(computeRemainingCapacity(20, 15, 10)).toBe(0);
    expect(computeRemainingCapacity(null, 15, 0)).toBeNull();
  });

  it("uses real per-line alegraItemId and warehouse on DIAN invoice payloads", () => {
    const context = {
      userId: "u1",
      transactionReference: "SHOP-123",
      purpose: "shop",
      amount: 150000,
      description: "Pedido BSKMT",
      warehouseId: "2",
      items: [
        {
          alegraItemId: "48",
          name: "Gorra BSKMT",
          reference: "gorra-bskmt",
          price: 75000,
          quantity: 2,
        },
      ],
    };
    const items = buildInvoiceItems(context, "77");
    expect(items[0].id).toBe("48");
    const payload = buildInvoicePayload(context, "26", "77", "5", "19");
    expect(payload.warehouse).toEqual({ id: "2" });
    expect(payload.items[0].id).toBe("48");
  });
});

describe("InventorySyncService live anti-overselling gatekeeper", () => {
  it("blocks online checkout when Alegra POS just sold the remaining stock", async () => {
    const { service, productDoc } = createMockInventorySyncService({
      productInitialStock: 3,
      alegraItemStockWh1: 1, // POS just sold 2 units!
      pendingQty: 0,
    });

    await expect(
      service.verifyLiveAvailabilityBeforeCheckout(
        [{ productSlug: "chaqueta-moto-pro", quantity: 2 }],
        "branch-1",
        "PICKUP",
      ),
    ).rejects.toThrow(ConflictException);

    // Local DB stock was immediately reconciled down to 1!
    expect(productDoc.stock).toBe(1);
  });

  it("blocks online checkout when Alegra stock minus active pending reservations is insufficient", async () => {
    const { service } = createMockInventorySyncService({
      productInitialStock: 3,
      alegraItemStockWh1: 2,
      pendingQty: 1, // 1 already held by unpaid online order -> only 1 left!
    });

    await expect(
      service.verifyLiveAvailabilityBeforeCheckout(
        [{ productSlug: "chaqueta-moto-pro", quantity: 2 }],
        "branch-1",
        "SHIPPING",
      ),
    ).rejects.toThrow(ConflictException);
  });

  it("blocks with-companion event registration (2 seats) when POS left only 1 spot in Alegra", async () => {
    const { service, eventDoc } = createMockInventorySyncService({
      eventMaxCap: 10,
      eventRegistered: 7,
      eventAlegraAvail: 1, // POS sold 2 spots -> posSoldCount becomes 2 -> only 1 spot left!
    });

    await expect(
      service.verifyLiveEventCapacity("track-day-bsk", 2),
    ).rejects.toThrow(BadRequestException);

    expect(eventDoc.posSoldCount).toBe(2);
  });
});
