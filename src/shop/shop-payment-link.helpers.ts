import { Logger, NotFoundException } from "@nestjs/common";
import { Model } from "mongoose";
import {
  OrderAlegraSyncStatus,
  OrderDocument,
  OrderStatus,
} from "./schemas/order.schema";
import { ProductDocument } from "./schemas/product.schema";
import type { KvCacheService } from "../kv/kv-cache.service";
import type { InventoryOperationsService } from "../inventory/inventory-operations.service";
import type { LogisticsService } from "../logistics/logistics.service";
import {
  InventoryEntityType,
  InventoryMovementType,
  InventoryReferenceType,
} from "../inventory/schemas/inventory-movement.schema";
import { invalidateAllShopCaches } from "../inventory/inventory-stock.helpers";
import { maskReference, sanitizeForLog } from "../common/utils/log-redact.util";

export interface LinkOrderPaymentDeps {
  orderModel: Model<OrderDocument>;
  productModel: Model<ProductDocument>;
  kvCache: KvCacheService;
  logger: Logger;
  inventoryOperationsService?: InventoryOperationsService;
  logisticsService?: LogisticsService;
}

async function deductReservedBranchStock(
  productModel: Model<ProductDocument>,
  item: OrderDocument["items"][number],
  targetBranchId: string,
): Promise<{ previousStock: number; newStock: number }> {
  const updatedProduct = await productModel
    .findOneAndUpdate(
      {
        slug: item.productSlug,
        branchStocks: {
          $elemMatch: {
            branchId: targetBranchId,
            stock: { $gte: item.quantity },
            reserved: { $gte: item.quantity },
          },
        },
      },
      {
        $inc: {
          "branchStocks.$.stock": -item.quantity,
          "branchStocks.$.reserved": -item.quantity,
          __v: 1,
        },
      },
      { returnDocument: "after" },
    )
    .lean();
  const entry = updatedProduct?.branchStocks?.find(
    (b) => b.branchId === targetBranchId,
  );
  if (!entry) {
    return { previousStock: 0, newStock: 0 };
  }
  return {
    newStock: entry.stock,
    previousStock: entry.stock + item.quantity,
  };
}

async function deductLateRecoveredItemStock(
  productModel: Model<ProductDocument>,
  logger: Logger,
  item: OrderDocument["items"][number],
  targetBranchId: string | null,
  orderNumber: string,
): Promise<{ previousStock: number; newStock: number }> {
  if (targetBranchId) {
    const updatedBranch = await productModel
      .findOneAndUpdate(
        {
          slug: item.productSlug,
          stock: { $gte: item.quantity },
          branchStocks: {
            $elemMatch: {
              branchId: targetBranchId,
              stock: { $gte: item.quantity },
              available: { $gte: item.quantity },
            },
          },
        },
        {
          $inc: {
            stock: -item.quantity,
            "branchStocks.$.stock": -item.quantity,
            "branchStocks.$.available": -item.quantity,
            __v: 1,
          },
        },
        { returnDocument: "after" },
      )
      .lean();
    const entry = updatedBranch?.branchStocks?.find(
      (b) => b.branchId === targetBranchId,
    );
    if (entry) {
      return {
        newStock: entry.available,
        previousStock: entry.available + item.quantity,
      };
    }
  }

  const legacyFilter: Record<string, unknown> = {
    slug: item.productSlug,
    stock: { $gte: item.quantity },
  };
  if (targetBranchId) {
    legacyFilter.$or = [
      { branchStocks: { $exists: false } },
      { branchStocks: { $size: 0 } },
    ];
  }
  const updatedLegacy = await productModel
    .findOneAndUpdate(
      legacyFilter,
      { $inc: { stock: -item.quantity, __v: 1 } },
      { returnDocument: "after" },
    )
    .lean();
  if (updatedLegacy) {
    return {
      newStock: updatedLegacy.stock,
      previousStock: updatedLegacy.stock + item.quantity,
    };
  }

  logger.warn(
    `Recovered late-approved order ${sanitizeForLog(orderNumber)} could not deduct stock for ${sanitizeForLog(item.productSlug)} (qty=${item.quantity}) — review inventory`,
  );
  return { previousStock: 0, newStock: 0 };
}

async function deductPaidOrderInventory(
  deps: Pick<
    LinkOrderPaymentDeps,
    "productModel" | "logger" | "inventoryOperationsService"
  >,
  order: OrderDocument,
  orderNumber: string,
  transactionReference: string,
  fromReservation: boolean,
): Promise<void> {
  await Promise.all(
    order.items.map(async (item) => {
      const targetBranchId = item.branchId ?? order.branchId ?? null;
      let stockDelta = { previousStock: 0, newStock: 0 };
      if (fromReservation && targetBranchId) {
        stockDelta = await deductReservedBranchStock(
          deps.productModel,
          item,
          targetBranchId,
        );
      } else if (!fromReservation) {
        stockDelta = await deductLateRecoveredItemStock(
          deps.productModel,
          deps.logger,
          item,
          targetBranchId,
          orderNumber,
        );
      }
      if (deps.inventoryOperationsService) {
        await deps.inventoryOperationsService.recordMovement({
          entityType: InventoryEntityType.PRODUCT,
          entitySlug: item.productSlug,
          entityName: item.productName,
          sku: item.sku ?? item.productSlug,
          branchId: targetBranchId,
          branchCode: order.branchCode ?? null,
          branchName: order.branchName ?? null,
          alegraItemId: item.alegraItemId ?? null,
          alegraWarehouseId:
            item.alegraWarehouseId ?? order.alegraWarehouseId ?? null,
          movementType: InventoryMovementType.ONLINE_SALE,
          quantityDelta: -item.quantity,
          previousStock: stockDelta.previousStock,
          newStock: stockDelta.newStock,
          referenceType: InventoryReferenceType.ORDER,
          referenceId: orderNumber,
          alegraSynced: false,
          notes: fromReservation
            ? `Pago aprobado (${transactionReference})`
            : `Pago aprobado tardíamente tras expiración de reserva (${transactionReference})`,
          actorId: order.userId,
        });
      }
    }),
  );
}

export async function executeLinkOrderPayment(
  deps: LinkOrderPaymentDeps,
  orderNumber: string,
  transactionReference: string,
  expectedUserId?: string,
): Promise<OrderDocument> {
  const ownerFilter = expectedUserId ? { userId: expectedUserId } : {};
  let order = await deps.orderModel.findOneAndUpdate(
    { orderNumber, ...ownerFilter, status: OrderStatus.PENDING },
    {
      transactionReference,
      status: OrderStatus.PAID,
      reservationExpiresAt: null,
    },
    { returnDocument: "after" },
  );
  let fromReservation = true;

  if (!order) {
    const existing = await deps.orderModel.findOne({
      orderNumber,
      ...ownerFilter,
    });
    if (
      existing?.transactionReference === transactionReference &&
      existing.status !== OrderStatus.PENDING &&
      existing.status !== OrderStatus.CANCELLED
    ) {
      return existing;
    }

    // Recover an auto-expired/unpaid CANCELLED order when Bold confirms a real
    // approved payment (e.g. buyer retried in Bold or PSE settled after 30-min hold).
    const recovered = await deps.orderModel.findOneAndUpdate(
      {
        orderNumber,
        ...ownerFilter,
        status: OrderStatus.CANCELLED,
        transactionReference: null,
      },
      {
        $set: {
          transactionReference,
          status: OrderStatus.PAID,
          reservationExpiresAt: null,
          alegraSyncStatus: OrderAlegraSyncStatus.PENDING,
        },
      },
      { returnDocument: "after" },
    );

    if (!recovered) {
      throw new NotFoundException(
        "Pedido no encontrado o ya no está pendiente de pago",
      );
    }

    order = recovered;
    fromReservation = false;
    deps.logger.warn(
      `Recovered CANCELLED shop order ${sanitizeForLog(orderNumber)} upon approved Bold payment ref=${maskReference(transactionReference)}`,
    );
  }

  await deductPaidOrderInventory(
    deps,
    order,
    orderNumber,
    transactionReference,
    fromReservation,
  );

  await invalidateAllShopCaches(deps.kvCache);

  if (deps.logisticsService) {
    await deps.logisticsService.onShopOrderPaid(order).catch(() => {});
  }

  deps.logger.log(
    `Order payment linked: ${sanitizeForLog(orderNumber)} ref=${maskReference(transactionReference)}`,
  );

  return order;
}
