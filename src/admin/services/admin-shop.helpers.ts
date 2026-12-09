import { BadRequestException, NotFoundException, Logger } from "@nestjs/common";
import { Model } from "mongoose";
import {
  OrderAlegraSyncStatus,
  OrderDocument,
  OrderStatus,
} from "../../shop/schemas/order.schema";
import { ProductDocument } from "../../shop/schemas/product.schema";
import type { KvCacheService } from "../../kv/kv-cache.service";
import type { InventorySyncService } from "../../inventory/inventory-sync.service";
import {
  InventoryEntityType,
  InventoryReferenceType,
} from "../../inventory/schemas/inventory-movement.schema";
import { restoreOrderStock } from "../../shop/shop.helpers";
import { parsePositiveInt } from "../../common/utils/pagination.util";
import { sanitizeForLog } from "../../common/utils/log-redact.util";

export const VALID_ORDER_TRANSITIONS: Record<string, Set<string>> = {
  [OrderStatus.PENDING]: new Set([OrderStatus.PAID, OrderStatus.CANCELLED]),
  [OrderStatus.PAID]: new Set([OrderStatus.SHIPPED, OrderStatus.CANCELLED]),
  [OrderStatus.SHIPPED]: new Set([OrderStatus.DELIVERED]),
  [OrderStatus.DELIVERED]: new Set(),
  [OrderStatus.CANCELLED]: new Set(),
};

export interface AdminListProductsFilters {
  status?: string;
  collection?: string;
  collectionName?: string;
  limit?: number;
  page?: number;
}

export function clampPagination(rawLimit?: number, rawPage?: number) {
  const limit = parsePositiveInt(rawLimit, 50, 100);
  const page = parsePositiveInt(rawPage, 1, 10000);
  const skip = (page - 1) * limit;
  return { limit, page, skip };
}

export function validateOrderStatusTransition(
  previousStatus: OrderStatus,
  nextStatus: OrderStatus,
  actorRole?: string,
  actorId?: string,
  orderNumber?: string,
  logger?: Logger,
) {
  if (
    nextStatus !== previousStatus &&
    !VALID_ORDER_TRANSITIONS[previousStatus]?.has(nextStatus)
  ) {
    throw new BadRequestException(
      `Transición de estado inválida: ${previousStatus} → ${nextStatus}`,
    );
  }

  const normalizedRole = (actorRole ?? "").toLowerCase();
  if (
    nextStatus === OrderStatus.PAID &&
    previousStatus !== OrderStatus.PAID &&
    normalizedRole !== "admin" &&
    normalizedRole !== "superadmin"
  ) {
    logger?.warn(
      `Blocked order-to-PAID transition by non-admin actor: order=${sanitizeForLog(orderNumber ?? "")} actor=${sanitizeForLog(actorId ?? "unknown")} role=${sanitizeForLog(actorRole ?? "unknown")}`,
    );
    throw new BadRequestException(
      "Solo un administrador puede marcar un pedido como pagado. Sube la evidencia del pago y pide a un admin que apruebe el cambio.",
    );
  }
}

export async function invalidateProductCacheHelper(
  kvCache: KvCacheService,
  slug?: string,
): Promise<void> {
  await kvCache.invalidatePrefix("shop:products:");
  await kvCache.invalidatePrefix("shop:upcoming:");
  if (slug) await kvCache.delete(`shop:product:${slug}`);
}

export interface UpdateOrderStatusDeps {
  orderModel: Model<OrderDocument>;
  productModel: Model<ProductDocument>;
  logger: Logger;
  kvCache?: KvCacheService;
  inventorySyncService?: InventorySyncService;
}

export interface UpdateOrderStatusInput {
  orderNumber: string;
  dto: { status: OrderStatus; trackingNumber?: string };
  actorId?: string;
  actorRole?: string;
}

async function restoreCancelledOrderInventory(
  deps: UpdateOrderStatusDeps,
  saved: OrderDocument,
  orderNumber: string,
  wasPaid: boolean,
): Promise<void> {
  await restoreOrderStock(
    deps.productModel,
    saved,
    deps.logger,
    orderNumber,
    wasPaid,
  );

  if (wasPaid && saved.alegraStockDeducted && deps.inventorySyncService) {
    const syncService = deps.inventorySyncService;
    const alegraItems = saved.items.filter(
      (item): item is (typeof saved.items)[number] & { alegraItemId: string } =>
        typeof item.alegraItemId === "string" && item.alegraItemId.length > 0,
    );
    await Promise.all(
      alegraItems.map((item) =>
        syncService
          .adjustAlegraItemStockDelta({
            entityType: InventoryEntityType.PRODUCT,
            entitySlug: item.productSlug,
            entityName: item.productName,
            alegraItemId: item.alegraItemId,
            alegraWarehouseId:
              item.alegraWarehouseId ?? saved.alegraWarehouseId ?? null,
            type: "in",
            quantity: item.quantity,
            referenceType: InventoryReferenceType.ORDER,
            referenceId: orderNumber,
            notes: `Devolución por cancelación administrativa de pedido ${orderNumber}`,
          })
          .catch(() => {}),
      ),
    );
  }

  if (deps.kvCache) {
    await invalidateProductCacheHelper(deps.kvCache);
  }
}

export async function executeUpdateOrderStatus(
  deps: UpdateOrderStatusDeps,
  input: UpdateOrderStatusInput,
): Promise<OrderDocument> {
  const { orderModel, logger } = deps;
  const { orderNumber, dto, actorId, actorRole } = input;

  const order = await orderModel.findOne({ orderNumber });
  if (!order) {
    throw new NotFoundException("Pedido no encontrado");
  }

  const previousStatus = order.status;
  validateOrderStatusTransition(
    previousStatus,
    dto.status,
    actorRole,
    actorId,
    orderNumber,
    logger,
  );

  // M-05: Atomically transition order status BEFORE mutating stock to prevent double-restock races.
  const updateFields: Record<string, unknown> = { status: dto.status };
  if (dto.trackingNumber) updateFields.trackingNumber = dto.trackingNumber;
  if (dto.status === OrderStatus.PAID) {
    updateFields.reservationExpiresAt = null;
  }
  if (dto.status === OrderStatus.CANCELLED) {
    updateFields.alegraSyncStatus = OrderAlegraSyncStatus.RESTORED;
    updateFields.alegraStockDeducted = false;
  }

  const saved = await orderModel.findOneAndUpdate(
    { orderNumber, status: previousStatus },
    { $set: updateFields },
    { returnDocument: "after" },
  );
  if (!saved) {
    throw new BadRequestException(
      "El estado del pedido cambió concurrentemente. Recarga e intenta nuevamente.",
    );
  }

  if (
    previousStatus === OrderStatus.PENDING &&
    dto.status === OrderStatus.PAID
  ) {
    // Convert branch reservations to physical sold stock on admin manual PAID transition.
    await Promise.all(
      saved.items.map(async (item) => {
        const targetBranchId = item.branchId ?? saved.branchId ?? null;
        if (!targetBranchId) return;
        await deps.productModel.updateOne(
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
        );
      }),
    );
    if (deps.kvCache) {
      await invalidateProductCacheHelper(deps.kvCache);
    }
  }

  if (
    dto.status === OrderStatus.CANCELLED &&
    previousStatus !== OrderStatus.CANCELLED
  ) {
    // Preserve prior alegraStockDeducted snapshot before restore so Alegra "in" runs at most once.
    const savedPlain = (typeof saved.toObject === "function"
      ? saved.toObject()
      : saved) as unknown as Record<string, unknown>;
    const cancelledWithPriorSync = {
      ...savedPlain,
      alegraStockDeducted: Boolean(order.alegraStockDeducted),
    } as unknown as OrderDocument;
    await restoreCancelledOrderInventory(
      deps,
      cancelledWithPriorSync,
      orderNumber,
      previousStatus === OrderStatus.PAID,
    );
  }

  logger.log(
    `Order status updated: ${sanitizeForLog(orderNumber)} ${previousStatus} -> ${dto.status} by ${sanitizeForLog(actorId ?? "unknown")}`,
  );
  return saved;
}
