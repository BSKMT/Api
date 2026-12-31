import { BadRequestException, Logger, NotFoundException } from "@nestjs/common";
import { Model } from "mongoose";
import {
  OrderAlegraSyncStatus,
  OrderDocument,
  OrderStatus,
} from "./schemas/order.schema";
import { ProductDocument } from "./schemas/product.schema";
import type { TransactionDocument } from "../payments/schemas/transaction.schema";
import type { KvCacheService } from "../kv/kv-cache.service";
import type { InventoryOperationsService } from "../inventory/inventory-operations.service";
import {
  InventoryEntityType,
  InventoryMovementType,
  InventoryReferenceType,
} from "../inventory/schemas/inventory-movement.schema";
import { invalidateAllShopCaches } from "../inventory/inventory-stock.helpers";
import { maskUserId, sanitizeForLog } from "../common/utils/log-redact.util";
import { restoreOrderStock } from "./shop-stock-restore.helpers";

async function hasApprovedShopPayment(
  transactionModel: Model<TransactionDocument> | undefined,
  orderNumber: string,
): Promise<boolean> {
  if (!transactionModel) return false;
  const exists = await transactionModel.exists({
    purpose: "shop",
    relatedReference: orderNumber,
    $or: [
      { status: "APPROVED" },
      {
        "webhookEvents.type": {
          $in: ["SALE_APPROVED", "PAYMENT_APPROVED"],
        },
      },
    ],
  });
  return Boolean(exists);
}

async function voidPendingShopTransactions(
  transactionModel: Model<TransactionDocument> | undefined,
  orderNumber: string,
  logger: Logger,
): Promise<void> {
  if (!transactionModel) return;
  try {
    await transactionModel.updateMany(
      {
        purpose: "shop",
        relatedReference: orderNumber,
        status: "PENDING",
      },
      { $set: { status: "VOIDED" } },
    );
  } catch (err: unknown) {
    logger.warn(
      `Failed to void pending Bold transactions for cancelled order=${sanitizeForLog(orderNumber)}: ${sanitizeForLog(err instanceof Error ? err.message : String(err))}`,
    );
  }
}

async function recordOrderReleaseMovements(
  inventoryOperationsService: InventoryOperationsService | undefined,
  params: {
    order: OrderDocument;
    snapshots: Map<string, { previousStock: number; newStock: number }>;
    referenceId: string;
    notes: string;
    actorId: string;
  },
): Promise<void> {
  if (!inventoryOperationsService) return;
  const { order, snapshots, referenceId, notes, actorId } = params;
  await Promise.all(
    order.items.map((oi) => {
      const snap = snapshots.get(oi.productSlug);
      return inventoryOperationsService.recordMovement({
        entityType: InventoryEntityType.PRODUCT,
        entitySlug: oi.productSlug,
        entityName: oi.productName,
        sku: oi.sku ?? oi.productSlug,
        branchId: oi.branchId ?? order.branchId ?? null,
        branchCode: order.branchCode ?? null,
        branchName: order.branchName ?? null,
        alegraItemId: oi.alegraItemId ?? null,
        alegraWarehouseId:
          oi.alegraWarehouseId ?? order.alegraWarehouseId ?? null,
        movementType: InventoryMovementType.ONLINE_RELEASE,
        quantityDelta: oi.quantity,
        previousStock: snap?.previousStock ?? 0,
        newStock: snap?.newStock ?? 0,
        referenceType: InventoryReferenceType.ORDER,
        referenceId,
        alegraSynced: false,
        notes,
        actorId,
      });
    }),
  );
}

export interface CancelPendingOrdersOptions {
  userId?: string;
  logger?: Logger;
  transactionModel?: Model<TransactionDocument>;
  kvCache?: KvCacheService;
  inventoryOperationsService?: InventoryOperationsService;
}

export async function cancelPendingOrdersOlderThan(
  orderModel: Model<OrderDocument>,
  productModel: Model<ProductDocument>,
  cutoff: Date,
  options: CancelPendingOrdersOptions = {},
): Promise<number> {
  const {
    userId,
    logger,
    transactionModel,
    kvCache,
    inventoryOperationsService,
  } = options;
  const log = logger ?? new Logger("ShopOrderHelpers");
  const filter: Record<string, unknown> = {
    status: OrderStatus.PENDING,
    $or: [
      { reservationExpiresAt: { $lte: new Date() } },
      { reservationExpiresAt: null, createdAt: { $lt: cutoff } },
      { reservationExpiresAt: { $exists: false }, createdAt: { $lt: cutoff } },
    ],
  };
  if (userId) filter.userId = userId;

  const staleOrders = await orderModel.find(filter).limit(200);
  const cancellationResults = await Promise.all(
    staleOrders.map(async (stale) => {
      if (await hasApprovedShopPayment(transactionModel, stale.orderNumber)) {
        log.warn(
          `Skipping expiration of shop order ${sanitizeForLog(stale.orderNumber)} — an approved Bold payment exists`,
        );
        return 0;
      }

      const updated = await orderModel.findOneAndUpdate(
        { _id: stale._id, status: OrderStatus.PENDING },
        {
          $set: {
            status: OrderStatus.CANCELLED,
            alegraSyncStatus: OrderAlegraSyncStatus.RESTORED,
          },
        },
        { returnDocument: "after" },
      );
      if (updated) {
        const snapshots = await restoreOrderStock(
          productModel,
          updated,
          log,
          updated.orderNumber,
          false,
        );
        await voidPendingShopTransactions(
          transactionModel,
          updated.orderNumber,
          log,
        );
        await recordOrderReleaseMovements(inventoryOperationsService, {
          order: updated,
          snapshots,
          referenceId: updated.orderNumber,
          notes: "Reserva liberada automáticamente por expiración",
          actorId: updated.userId,
        });
        return 1;
      }
      return 0;
    }),
  );
  const count = cancellationResults.reduce<number>(
    (acc, curr) => acc + curr,
    0,
  );
  if (count > 0) {
    await invalidateAllShopCaches(kvCache);
  }
  return count;
}

export interface CancelOrderDeps {
  orderModel: Model<OrderDocument>;
  productModel: Model<ProductDocument>;
  logger: Logger;
  transactionModel?: Model<TransactionDocument>;
  kvCache?: KvCacheService;
  inventoryOperationsService?: InventoryOperationsService;
}

export async function executeCancelOrder(
  deps: CancelOrderDeps,
  userId: string,
  orderNumber: string,
): Promise<{ message: string }> {
  const {
    orderModel,
    productModel,
    logger,
    transactionModel,
    kvCache,
    inventoryOperationsService,
  } = deps;
  if (await hasApprovedShopPayment(transactionModel, orderNumber)) {
    logger.warn(
      `Blocked client cancellation of shop order ${sanitizeForLog(orderNumber)} — an approved Bold payment exists`,
    );
    throw new BadRequestException(
      "No se puede cancelar un pedido que ya tiene un pago aprobado.",
    );
  }

  const order = await orderModel.findOneAndUpdate(
    { userId, orderNumber, status: OrderStatus.PENDING },
    {
      $set: {
        status: OrderStatus.CANCELLED,
        alegraSyncStatus: OrderAlegraSyncStatus.RESTORED,
      },
    },
    { returnDocument: "after" },
  );

  if (!order) {
    const existing = await orderModel.findOne({ userId, orderNumber });
    if (!existing) {
      throw new NotFoundException("Pedido no encontrado");
    }
    if (existing.status === OrderStatus.CANCELLED) {
      throw new BadRequestException("El pedido ya está cancelado");
    }
    throw new BadRequestException(
      "No se puede cancelar un pedido que ya fue pagado o enviado",
    );
  }

  const snapshots = await restoreOrderStock(
    productModel,
    order,
    logger,
    orderNumber,
    false,
  );
  await voidPendingShopTransactions(transactionModel, orderNumber, logger);
  await invalidateAllShopCaches(kvCache);
  await recordOrderReleaseMovements(inventoryOperationsService, {
    order,
    snapshots,
    referenceId: orderNumber,
    notes: "Reserva liberada por cancelación del cliente",
    actorId: userId,
  });

  logger.log(
    `Order cancelled: ${sanitizeForLog(orderNumber)} user=${maskUserId(userId)}`,
  );

  return { message: "Pedido cancelado exitosamente" };
}
