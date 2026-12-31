import { BadRequestException, ForbiddenException } from "@nestjs/common";
import { AdminBranchesController } from "./inventory/controllers/admin-branches.controller";
import {
  executeAdjustCourseCapacity,
  executeAdjustEventCapacity,
} from "./inventory/inventory-operations-capacity-adjust.helpers";
import { executeFindByBarcodeOrSku } from "./inventory/inventory-operations-overview.helpers";
import { InventoryEntityType } from "./inventory/schemas/inventory-movement.schema";
import { executeCancelOrder } from "./shop/shop-order-cancel.helpers";

describe("Security Audit 2026 Remediation — Inventory & Shop", () => {
  describe("Inventory branch scoping & authorization", () => {
    const branchScopedReq = {
      user: {
        userId: "admin-1",
        role: "ADMIN",
        adminPermissions: ["inventory"],
        assignedBranchId: "branch-A",
      },
    };

    it("enforces branch scope on AdminBranchesController read/write/create/delete/sync", async () => {
      const branchesService = {
        listBranches: jest
          .fn()
          .mockResolvedValue([{ _id: "branch-A" }, { _id: "branch-B" }]),
        getBranchById: jest.fn().mockResolvedValue({
          _id: "branch-A",
          isDefault: false,
          status: "ACTIVE",
        }),
        createBranch: jest.fn(),
        updateBranch: jest.fn().mockResolvedValue({ _id: "branch-A" }),
        deleteBranch: jest.fn(),
        syncWarehousesFromAlegra: jest.fn(),
      };
      const controller = new AdminBranchesController(branchesService as never);

      const listRes = await controller.list(branchScopedReq as never);
      expect(listRes.total).toBe(1);
      expect(String(listRes.branches[0]._id)).toBe("branch-A");

      await expect(
        controller.getOne(branchScopedReq as never, "branch-B"),
      ).rejects.toThrow(ForbiddenException);
      await expect(
        controller.create(branchScopedReq as never, {} as never),
      ).rejects.toThrow(ForbiddenException);
      await expect(
        controller.deactivate(branchScopedReq as never, "branch-A"),
      ).rejects.toThrow(ForbiddenException);
      await expect(
        controller.syncFromAlegra(branchScopedReq as never),
      ).rejects.toThrow(ForbiddenException);
      await expect(
        controller.update(branchScopedReq as never, "branch-A", {
          isDefault: true,
        }),
      ).rejects.toThrow(ForbiddenException);
      await expect(
        controller.update(branchScopedReq as never, "branch-A", {
          isDefault: false,
          status: "ACTIVE" as never,
          schedule: "Lun-Sab 9am-6pm",
        }),
      ).resolves.toEqual({ _id: "branch-A" });
    });

    it("blocks cross-branch event and course capacity adjustments", async () => {
      await expect(
        executeAdjustEventCapacity({
          eventModel: {
            findOne: jest.fn().mockResolvedValue({
              slug: "rodada-1",
              branchId: "branch-B",
              maxCapacity: 50,
            }),
          } as never,
          alegraService: { isAlegraEnabled: () => false } as never,
          kvCache: {} as never,
          emitOperationAudit: jest.fn(),
          recordMovement: jest.fn(),
          dto: {
            entityType: InventoryEntityType.EVENT,
            entitySlug: "rodada-1",
            type: "in",
            quantity: 5,
            reason: "Ajuste",
            branchId: "branch-A",
          },
          actorId: "admin-1",
          actorName: "Admin",
        }),
      ).rejects.toThrow(ForbiddenException);

      await expect(
        executeAdjustCourseCapacity({
          courseModel: {
            findOne: jest.fn().mockResolvedValue({
              slug: "curso-1",
              branchId: null,
              maxCapacity: 20,
            }),
          } as never,
          alegraService: { isAlegraEnabled: () => false } as never,
          kvCache: {} as never,
          emitOperationAudit: jest.fn(),
          recordMovement: jest.fn(),
          dto: {
            entityType: InventoryEntityType.COURSE,
            entitySlug: "curso-1",
            type: "in",
            quantity: 2,
            reason: "Ajuste",
            branchId: "branch-A",
          },
          actorId: "admin-1",
          actorName: "Admin",
        }),
      ).rejects.toThrow(ForbiddenException);
    });

    it("filters barcode lookup branchStocks to the caller's scopedBranchId", async () => {
      const productModel = {
        findOne: jest.fn().mockReturnValue({
          lean: jest.fn().mockResolvedValue({
            slug: "casco-1",
            stock: 15,
            branchStocks: [
              { branchId: "branch-A", available: 4 },
              { branchId: "branch-B", available: 11 },
            ],
          }),
        }),
      };

      const res = await executeFindByBarcodeOrSku(
        productModel as never,
        "casco-1",
        "branch-A",
      );
      expect(res.stock).toBe(4);
      expect(res.branchStocks).toEqual([
        { branchId: "branch-A", available: 4 },
      ]);
    });
  });

  describe("Shop cancel approved-payment guard", () => {
    it("blocks client cancellation when an approved Bold transaction exists", async () => {
      const findOneAndUpdate = jest.fn();
      await expect(
        executeCancelOrder(
          {
            orderModel: { findOneAndUpdate } as never,
            productModel: {} as never,
            transactionModel: {
              exists: jest.fn().mockResolvedValue({ _id: "tx-1" }),
            } as never,
            logger: { warn: jest.fn(), log: jest.fn() } as never,
          },
          "u-1",
          "ORD-PAID-1",
        ),
      ).rejects.toThrow(BadRequestException);

      expect(findOneAndUpdate).not.toHaveBeenCalled();
    });
  });
});
