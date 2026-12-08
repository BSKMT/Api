import {
  ConflictException,
  BadRequestException,
  ForbiddenException,
} from "@nestjs/common";
import { InventorySyncService } from "./inventory-sync.service";
import {
  buildAlegraReference,
  computeOnlineSellableStock,
  computeRemainingCapacity,
  extractAlegraWarehouseStocks,
  parseAlegraQuantity,
} from "./inventory-stock.helpers";
import {
  reconcileEventOrCourseFromAlegraItem,
  reconcileSingleProductFromAlegraItem,
} from "./inventory-sync-reconcile.helpers";
import {
  buildInvoiceItems,
  buildInvoicePayload,
} from "../alegra/alegra-invoice.helpers";
import { BranchStatus } from "./schemas/branch.schema";
import {
  InventoryEntityType,
  InventoryMovementSchema,
  InventoryReferenceType,
} from "./schemas/inventory-movement.schema";
import { checkAdminModulePermissions } from "../common/guards/roles.guard";
import { isBffOriginVerified } from "../bootstrap/security";
import { handleReEnrollment } from "../events/events-course.helpers";
import { executeCancelCourseEnrollment } from "../events/events-course-progress.helpers";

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

describe("Cycle 13 Security Audit Regression Tests (NIST CSF 2.0)", () => {
  it("PR.AA-05: blocks %2Fconfig path substring bypass in RolesGuard for config-only admins", () => {
    expect(() =>
      checkAdminModulePermissions(
        ["config"],
        "/api/admin/inventory/barcode/foo%2Fconfig",
      ),
    ).toThrow(ForbiddenException);
    expect(() =>
      checkAdminModulePermissions(["config"], "/api/admin/inventory/config"),
    ).not.toThrow();
  });

  it("PR.AA-03: isBffOriginVerified trusts only x-cf-origin-secret, never general x-bskmt-origin-secret", () => {
    const secret = "s".repeat(64);
    expect(
      isBffOriginVerified(
        { headers: { "x-bskmt-origin-secret": secret } },
        secret,
        true,
      ),
    ).toBe(false);
    expect(
      isBffOriginVerified(
        { headers: { "x-cf-origin-secret": secret } },
        secret,
        true,
      ),
    ).toBe(true);
  });

  it("PR.DS-10: parseAlegraQuantity clamps extreme and invalid numbers safely", () => {
    expect(parseAlegraQuantity(1e300)).toBe(1_000_000);
    expect(parseAlegraQuantity(-5)).toBe(0);
    expect(parseAlegraQuantity(Number.NaN)).toBe(0);
    expect(parseAlegraQuantity("42.9")).toBe(42);
  });

  it("PR.DS-10: unpaid PENDING event registrations never erase posSoldCount during Alegra reconciliation", async () => {
    const eventDoc = {
      slug: "rodada-sierra",
      title: "Rodada Sierra",
      maxCapacity: 10,
      registeredCount: 5, // 5 unpaid PENDING online seats (NOT deducted from Alegra yet)
      posSoldCount: 5, // 5 POS tickets already sold in Alegra -> Alegra reports 5 available
      alegraItemId: "99",
      alegraWarehouseId: "1",
      save: function () {
        return Promise.resolve(this);
      },
    };
    const res = await reconcileEventOrCourseFromAlegraItem({
      entityType: InventoryEntityType.EVENT,
      doc: eventDoc as never,
      alegraItem: {
        id: "99",
        name: "Rodada Sierra",
        description: null,
        reference: "evt-rodada-sierra",
        price: [{ price: 80000 }],
        type: "product",
        status: "active",
        inventory: {
          unit: "unit",
          availableQuantity: 5,
          warehouses: [{ id: "1", name: "Central", availableQuantity: 5 }],
        },
      },
      recordMovement: () => Promise.resolve(null),
      referenceType: InventoryReferenceType.CRON_RECONCILE,
      referenceId: "TEST-SYNC",
      syncedOnlineOccupied: 0, // 0 online seats deducted in Alegra so far
    });

    // Must preserve all 5 POS sales (not erase posSoldCount to 0 -> prevents 2x overselling!)
    expect(res.posSoldCount).toBe(5);
    expect(eventDoc.posSoldCount).toBe(5);
  });

  it("PR.DS-10: sold-out warehouse resets local stock to 0 and all-disabled online branches fail closed to 0", async () => {
    const productDoc = {
      slug: "guantes-bsk",
      name: "Guantes BSK",
      sku: "GNT-01",
      stock: 10,
      lowStockThreshold: 2,
      alegraItemId: "55",
      branchStocks: [
        {
          branchId: "b1",
          branchCode: "SUR",
          branchName: "Sede Sur",
          alegraWarehouseId: "2",
          stock: 6,
          reserved: 0,
          available: 6,
          minStock: 2,
          updatedAt: new Date(),
        },
      ],
      save: function () {
        return Promise.resolve(this);
      },
    };
    const branches = [
      {
        _id: "b1",
        code: "SUR",
        name: "Sede Sur",
        status: BranchStatus.ACTIVE,
        isDefault: true,
        isOnlineFulfillmentEnabled: false, // Online fulfillment disabled!
        allowsPickup: false,
        alegraWarehouseId: "2",
      },
    ];
    const res = await reconcileSingleProductFromAlegraItem({
      product: productDoc as never,
      alegraItem: {
        id: "55",
        name: "Guantes BSK",
        description: null,
        reference: "GNT-01",
        price: [{ price: 90000 }],
        type: "product",
        status: "active",
        inventory: {
          unit: "unit",
          availableQuantity: 4,
          // Warehouse "2" sold out and omitted by Alegra, while Warehouse "1" has 4
          warehouses: [{ id: "1", name: "Central", availableQuantity: 4 }],
        },
      },
      branches: branches as never,
      pendingReservations: new Map(),
      recordMovement: () => Promise.resolve(null),
      referenceType: InventoryReferenceType.CRON_RECONCILE,
      referenceId: "TEST-SOLDOUT",
    });

    expect(productDoc.branchStocks[0].stock).toBe(0);
    expect(res.newStock).toBe(0);
    expect(productDoc.stock).toBe(0);
  });

  it("PR.DS-10: VersionError on concurrent reservation aborts stale reconciliation overwrite safely", async () => {
    const productDoc = {
      slug: "casco-pro",
      name: "Casco Pro",
      sku: "CSC-01",
      stock: 1,
      lowStockThreshold: 1,
      alegraItemId: "77",
      branchStocks: [],
      save: () => {
        const err = new Error("No matching document found for id");
        err.name = "VersionError";
        return Promise.reject(err);
      },
    };
    const res = await reconcileSingleProductFromAlegraItem({
      product: productDoc as never,
      alegraItem: {
        id: "77",
        name: "Casco Pro",
        description: null,
        reference: "CSC-01",
        price: [{ price: 450000 }],
        type: "product",
        status: "active",
        inventory: { unit: "unit", availableQuantity: 2, warehouses: [] },
      },
      branches: [],
      pendingReservations: new Map(),
      recordMovement: () => Promise.resolve(null),
      referenceType: InventoryReferenceType.ORDER,
      referenceId: "LIVE-RACE",
    });

    expect(res.changed).toBe(false);
    expect(res.newStock).toBe(1);
  });

  it("PR.DS-10: handleReEnrollment resets alegraStockSynced and executeCancelCourseEnrollment clears it atomically", async () => {
    let capturedSet: Record<string, unknown> = {};
    const enrollmentModel = {
      findOneAndUpdate: (
        _filter: unknown,
        update: { $set: Record<string, unknown> },
      ) => {
        capturedSet = update.$set;
        return Promise.resolve({
          _id: "enr-1",
          status: update.$set.status,
          alegraStockSynced: false,
        });
      },
    };
    const courseModel = {
      findOneAndUpdate: () => Promise.resolve({ slug: "curso-1" }),
      updateOne: () => Promise.resolve({ modifiedCount: 1 }),
    };
    await handleReEnrollment({
      courseModel: courseModel as never,
      courseEnrollmentModel: enrollmentModel as never,
      existing: {
        _id: "enr-1",
        status: "CANCELLED",
        alegraStockSynced: true,
      } as never,
      course: { maxCapacity: 10 } as never,
      courseSlug: "curso-1",
      userId: "u-1",
      pricing: {
        amount: 0,
        basePrice: 0,
        discountPercent: 0,
        requiresPayment: false,
      } as never,
      logger: { log: () => {}, warn: () => {} } as never,
    });
    expect(capturedSet.alegraStockSynced).toBe(false);
    expect(capturedSet.alegraAdjustmentId).toBeNull();

    let cancelUpdate: Record<string, unknown> = {};
    const cancelModel = {
      findOneAndUpdate: (
        _filter: unknown,
        update: { $set: Record<string, unknown> },
      ) => {
        cancelUpdate = update.$set;
        return Promise.resolve({
          _id: "enr-1",
          status: "ACTIVE",
          alegraStockSynced: false,
          paymentConfirmed: true,
          transactionReference: null,
        });
      },
    };
    const cancelRes = await executeCancelCourseEnrollment(
      courseModel as never,
      cancelModel as never,
      { create: () => Promise.resolve() } as never,
      "u-1",
      "curso-1",
      { log: () => {}, warn: () => {} } as never,
    );
    expect(cancelUpdate.alegraStockSynced).toBe(false);
    expect(cancelRes.hadAlegraStockSynced).toBe(false);
  });

  it("RS.AN-06: InventoryMovementSchema registers append-only immutability hooks", () => {
    const preHooks = (
      InventoryMovementSchema as unknown as {
        s?: { hooks?: { _pres?: Map<string, unknown[]> } };
      }
    ).s?.hooks?._pres;
    expect(preHooks?.has("save")).toBe(true);
    expect(preHooks?.has("updateOne")).toBe(true);
    expect(preHooks?.has("deleteMany")).toBe(true);
    expect(preHooks?.has("findOneAndUpdate")).toBe(true);
  });
});
