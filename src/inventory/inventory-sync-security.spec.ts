import { ForbiddenException } from "@nestjs/common";
import { parseAlegraQuantity } from "./inventory-stock.helpers";
import {
  reconcileEventOrCourseFromAlegraItem,
  reconcileSingleProductFromAlegraItem,
} from "./inventory-sync-reconcile.helpers";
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
