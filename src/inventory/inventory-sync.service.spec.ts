import { ConflictException, BadRequestException } from "@nestjs/common";
import { InventorySyncService } from "./inventory-sync.service";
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
import { BranchStatus } from "./schemas/branch.schema";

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
  function createMockService(overrides: {
    alegraItemStockWh1?: number;
    productInitialStock?: number;
    pendingQty?: number;
    eventMaxCap?: number;
    eventRegistered?: number;
    eventAlegraAvail?: number;
  }) {
    const branchDoc = {
      _id: "branch-1",
      code: "CENTRAL",
      name: "Sede Central",
      status: BranchStatus.ACTIVE,
      isDefault: true,
      isOnlineFulfillmentEnabled: true,
      allowsPickup: true,
      allowsPosSales: true,
      alegraWarehouseId: "1",
    };

    const productDoc = {
      slug: "chaqueta-moto-pro",
      name: "Chaqueta Moto Pro",
      sku: "CHQ-PRO",
      status: "published",
      stock: overrides.productInitialStock ?? 3,
      lowStockThreshold: 2,
      alegraItemId: "48",
      alegraSyncStatus: "SYNCED",
      branchStocks: [
        {
          branchId: "branch-1",
          branchCode: "CENTRAL",
          branchName: "Sede Central",
          alegraWarehouseId: "1",
          stock: overrides.productInitialStock ?? 3,
          reserved: 0,
          available: overrides.productInitialStock ?? 3,
          minStock: 2,
          updatedAt: new Date(),
        },
      ],
      save: function () {
        return Promise.resolve(this);
      },
    };

    const eventDoc = {
      slug: "track-day-bsk",
      title: "Track Day BSK",
      status: "published",
      maxCapacity: overrides.eventMaxCap ?? 10,
      registeredCount: overrides.eventRegistered ?? 7,
      posSoldCount: 0,
      alegraItemId: "75",
      alegraWarehouseId: "1",
      alegraSyncEnabled: true,
      save: function () {
        return Promise.resolve(this);
      },
    };

    const configDoc = {
      _id: "cfg-1",
      key: "global",
      syncEnabled: true,
      strictLiveCheckOnCheckout: true,
      strictFailClosedOnAlegraError: false,
      lowStockAlertThreshold: 3,
      pendingOrderHoldMinutes: 30,
      posSalesPollingEnabled: true,
    };

    const pendingOrders =
      (overrides.pendingQty ?? 0) > 0
        ? [
            {
              branchId: "branch-1",
              items: [
                {
                  productSlug: "chaqueta-moto-pro",
                  quantity: overrides.pendingQty,
                  branchId: "branch-1",
                },
              ],
            },
          ]
        : [];

    const branchModel = {
      find: () => ({
        sort: () => ({ lean: () => Promise.resolve([branchDoc]) }),
      }),
      findById: () => ({ lean: () => Promise.resolve(branchDoc) }),
    };

    const configModel = {
      findOne: () => Promise.resolve(configDoc),
      create: () => Promise.resolve(configDoc),
      updateOne: () => Promise.resolve({ modifiedCount: 1 }),
    };

    const productModel = {
      find: () => Promise.resolve([productDoc]),
      findOne: () => Promise.resolve(productDoc),
    };

    const orderModel = {
      find: () => ({
        select: () => ({ lean: () => Promise.resolve(pendingOrders) }),
      }),
    };

    const eventModel = {
      findOne: () => Promise.resolve(eventDoc),
    };

    const courseModel = {
      findOne: () => Promise.resolve(null),
    };

    const alegraService = {
      isAlegraEnabled: () => true,
      registerInventoryWebhookHandler: () => {},
      getItemById: (id: string) => {
        if (id === "48") {
          const qty = overrides.alegraItemStockWh1 ?? 1;
          return Promise.resolve({
            ok: true,
            status: 200,
            item: {
              id: "48",
              name: "Chaqueta Moto Pro",
              description: null,
              reference: "CHQ-PRO",
              price: [{ price: 320000 }],
              type: "product",
              status: "active",
              inventory: {
                unit: "unit",
                availableQuantity: qty,
                warehouses: [
                  { id: "1", name: "Central", availableQuantity: qty },
                ],
              },
            },
          });
        }
        const evtQty = overrides.eventAlegraAvail ?? 1;
        return Promise.resolve({
          ok: true,
          status: 200,
          item: {
            id: "75",
            name: "Track Day BSK",
            description: null,
            reference: "evt-track-day-bsk",
            price: [{ price: 150000 }],
            type: "product",
            status: "active",
            inventory: {
              unit: "unit",
              availableQuantity: evtQty,
              warehouses: [
                { id: "1", name: "Central", availableQuantity: evtQty },
              ],
            },
          },
        });
      },
    };

    const kvCache = {
      delete: () => Promise.resolve(),
      invalidatePrefix: () => Promise.resolve(),
    };

    const operationsService = {
      recordMovement: () => Promise.resolve(null),
    };

    const branchesService = {
      listBranches: () => Promise.resolve([branchDoc]),
      getDefaultBranch: () => Promise.resolve(branchDoc),
      syncWarehousesFromAlegra: () =>
        Promise.resolve({
          synced: 1,
          created: 0,
          updated: 1,
          warehouses: [],
        }),
    };

    const service = new InventorySyncService(
      branchModel as never,
      configModel as never,
      productModel as never,
      orderModel as never,
      eventModel as never,
      courseModel as never,
      alegraService as never,
      branchesService as never,
      operationsService as never,
      kvCache as never,
    );

    return { service, productDoc, eventDoc };
  }

  it("blocks online checkout when Alegra POS just sold the remaining stock", async () => {
    const { service, productDoc } = createMockService({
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
    const { service } = createMockService({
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
    const { service, eventDoc } = createMockService({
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
