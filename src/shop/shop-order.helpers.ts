import {
  BadRequestException,
  ConflictException,
  Logger,
  NotFoundException,
} from "@nestjs/common";
import { Model } from "mongoose";
import {
  OrderAlegraSyncStatus,
  OrderDocument,
  OrderFulfillmentType,
  OrderStatus,
} from "./schemas/order.schema";
import { ProductDocument } from "./schemas/product.schema";
import type { TransactionDocument } from "../payments/schemas/transaction.schema";
import type { KvCacheService } from "../kv/kv-cache.service";
import type { InventorySyncService } from "../inventory/inventory-sync.service";
import type { InventoryOperationsService } from "../inventory/inventory-operations.service";
import type {
  LogisticsService,
  VerifiedCheckoutRate,
} from "../logistics/logistics.service";
import {
  InventoryEntityType,
  InventoryMovementType,
  InventoryReferenceType,
} from "../inventory/schemas/inventory-movement.schema";
import { invalidateAllShopCaches } from "../inventory/inventory-stock.helpers";
import { CreateOrderDto } from "./dto/create-order.dto";
import {
  maskAmount,
  maskUserId,
  sanitizeForLog,
} from "../common/utils/log-redact.util";
import {
  isShopMember,
  generateOrderNumber,
  processOrderItems,
  rollbackStock,
  restoreOrderStock,
  type SelectedOrderBranchContext,
} from "./shop.helpers";

const SHOP_ORDER_LOCK_TTL_SECONDS = 60;
const SHOP_ORDER_LOCK_WINDOW_MS = 15_000;
const DEFAULT_HOLD_MINUTES = 30;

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
      if (transactionModel) {
        const hasApprovedPayment = await transactionModel.exists({
          purpose: "shop",
          relatedReference: stale.orderNumber,
          $or: [
            { status: "APPROVED" },
            {
              "webhookEvents.type": {
                $in: ["SALE_APPROVED", "PAYMENT_APPROVED"],
              },
            },
          ],
        });
        if (hasApprovedPayment) {
          log.warn(
            `Skipping expiration of shop order ${sanitizeForLog(stale.orderNumber)} — an approved Bold payment exists`,
          );
          return 0;
        }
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
        if (inventoryOperationsService) {
          await Promise.all(
            updated.items.map((oi) => {
              const snap = snapshots.get(oi.productSlug);
              return inventoryOperationsService.recordMovement({
                entityType: InventoryEntityType.PRODUCT,
                entitySlug: oi.productSlug,
                entityName: oi.productName,
                sku: oi.sku ?? oi.productSlug,
                branchId: oi.branchId ?? updated.branchId ?? null,
                branchCode: updated.branchCode ?? null,
                branchName: updated.branchName ?? null,
                alegraItemId: oi.alegraItemId ?? null,
                alegraWarehouseId:
                  oi.alegraWarehouseId ?? updated.alegraWarehouseId ?? null,
                movementType: InventoryMovementType.ONLINE_RELEASE,
                quantityDelta: oi.quantity,
                previousStock: snap?.previousStock ?? 0,
                newStock: snap?.newStock ?? 0,
                referenceType: InventoryReferenceType.ORDER,
                referenceId: updated.orderNumber,
                alegraSynced: false,
                notes: "Reserva liberada automáticamente por expiración",
                actorId: updated.userId,
              });
            }),
          );
        }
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

export interface CreateOrderDeps {
  orderModel: Model<OrderDocument>;
  productModel: Model<ProductDocument>;
  logger: Logger;
  kvCache?: KvCacheService;
  transactionModel?: Model<TransactionDocument>;
  inventorySyncService?: InventorySyncService;
  inventoryOperationsService?: InventoryOperationsService;
  logisticsService?: LogisticsService;
}

async function acquireShopOrderLock(
  kvCache: KvCacheService | undefined,
  lockKey: string,
): Promise<void> {
  if (!kvCache) return;
  const existingLock = await kvCache
    .get<{ expiresAt: number }>(lockKey, true)
    .catch(() => null);
  if (existingLock && existingLock.expiresAt > Date.now()) {
    throw new ConflictException(
      "Ya tienes un pedido en proceso. Intenta nuevamente en unos segundos.",
    );
  }
  await kvCache
    .set(
      lockKey,
      { expiresAt: Date.now() + SHOP_ORDER_LOCK_WINDOW_MS },
      SHOP_ORDER_LOCK_TTL_SECONDS,
      true,
    )
    .catch(() => {});
}

async function resolveLiveCheckoutBranch(
  inventorySyncService: InventorySyncService | undefined,
  dto: CreateOrderDto,
  fulfillmentType: OrderFulfillmentType,
): Promise<SelectedOrderBranchContext | null> {
  if (!inventorySyncService) return null;
  const liveCheck =
    await inventorySyncService.verifyLiveAvailabilityBeforeCheckout(
      dto.items,
      dto.branchId ?? null,
      fulfillmentType,
    );
  if (!liveCheck.branch) return null;
  return {
    branchId: String(liveCheck.branch._id),
    branchCode: liveCheck.branch.code,
    branchName: liveCheck.branch.name,
    alegraWarehouseId: liveCheck.branch.alegraWarehouseId ?? null,
  };
}

async function recordOrderCreationMovements(
  inventoryOperationsService: InventoryOperationsService | undefined,
  orderItems: OrderDocument["items"],
  selectedBranchCtx: SelectedOrderBranchContext | null,
  params: {
    orderNumber: string;
    fulfillmentType: OrderFulfillmentType;
    isFreeOrder: boolean;
    userId: string;
    stockSnapshots?: Map<string, { previousStock: number; newStock: number }>;
  },
): Promise<void> {
  if (!inventoryOperationsService) return;
  await Promise.all(
    orderItems.map((oi) => {
      const snap = params.stockSnapshots?.get(oi.productSlug);
      return inventoryOperationsService.recordMovement({
        entityType: InventoryEntityType.PRODUCT,
        entitySlug: oi.productSlug,
        entityName: oi.productName,
        sku: oi.sku ?? oi.productSlug,
        branchId: selectedBranchCtx?.branchId ?? null,
        branchCode: selectedBranchCtx?.branchCode ?? null,
        branchName: selectedBranchCtx?.branchName ?? null,
        alegraItemId: oi.alegraItemId ?? null,
        alegraWarehouseId: selectedBranchCtx?.alegraWarehouseId ?? null,
        movementType: params.isFreeOrder
          ? InventoryMovementType.ONLINE_SALE
          : InventoryMovementType.ONLINE_RESERVE,
        quantityDelta: -oi.quantity,
        previousStock: snap?.previousStock ?? 0,
        newStock: snap?.newStock ?? 0,
        referenceType: InventoryReferenceType.ORDER,
        referenceId: params.orderNumber,
        alegraSynced: false,
        notes: `Reserva en línea (${params.fulfillmentType})`,
        actorId: params.userId,
      });
    }),
  );
}

async function deductFreeOrderFromAlegra(
  deps: Pick<CreateOrderDeps, "inventorySyncService" | "orderModel">,
  saved: OrderDocument,
  orderItems: OrderDocument["items"],
  selectedBranchCtx: SelectedOrderBranchContext | null,
  orderNumber: string,
): Promise<void> {
  if (!deps.inventorySyncService) return;
  const syncService = deps.inventorySyncService;
  const alegraItems = orderItems.filter(
    (oi): oi is (typeof orderItems)[number] & { alegraItemId: string } =>
      typeof oi.alegraItemId === "string" && oi.alegraItemId.length > 0,
  );
  if (alegraItems.length === 0) {
    return;
  }
  const results = await Promise.all(
    alegraItems.map((oi) =>
      syncService
        .adjustAlegraItemStockDelta({
          entityType: InventoryEntityType.PRODUCT,
          entitySlug: oi.productSlug,
          entityName: oi.productName,
          alegraItemId: oi.alegraItemId,
          alegraWarehouseId: selectedBranchCtx?.alegraWarehouseId ?? null,
          type: "out",
          quantity: oi.quantity,
          referenceType: InventoryReferenceType.ORDER,
          referenceId: orderNumber,
          notes: `Pedido BSKMT $0 (${orderNumber})`,
        })
        .catch(() => null),
    ),
  );
  const allSucceeded = results.every(Boolean);
  await deps.orderModel.updateOne(
    { _id: saved._id },
    {
      $set: {
        alegraStockDeducted: allSucceeded,
        alegraSyncStatus: allSucceeded
          ? OrderAlegraSyncStatus.ADJUSTED
          : OrderAlegraSyncStatus.FAILED,
      },
    },
  );
}

async function resolveVerifiedShippingRateForOrder(
  deps: CreateOrderDeps,
  userId: string,
  dto: CreateOrderDto,
  fulfillmentType: OrderFulfillmentType,
): Promise<VerifiedCheckoutRate | null> {
  if (
    fulfillmentType !== OrderFulfillmentType.SHIPPING ||
    !dto.shippingQuoteId ||
    !dto.shippingRateId ||
    !deps.logisticsService
  ) {
    return null;
  }
  return deps.logisticsService.validateCheckoutRate(
    userId,
    dto.shippingQuoteId,
    dto.shippingRateId,
    dto.shippingDestination?.postalCode ?? null,
  );
}

function buildNormalizedShippingDestination(dto: CreateOrderDto) {
  const dest = dto.shippingDestination;
  if (!dest) return null;
  return {
    recipientName: dest.recipientName?.trim() || null,
    phone: dest.phone?.trim() || null,
    email: dest.email?.trim().toLowerCase() || null,
    street1: dest.street1.trim(),
    apartmentNumber: dest.apartmentNumber?.trim() || null,
    neighborhood: dest.neighborhood?.trim() || null,
    city: dest.city.trim(),
    department: dest.department.trim(),
    postalCode: dest.postalCode.replace(/\D/g, ""),
    countryCode: (dest.countryCode || "CO").toUpperCase(),
    reference: dest.reference?.trim() || null,
  };
}

function formatFallbackOrderShippingAddress(
  dto: CreateOrderDto,
): string | null {
  const explicit = dto.shippingAddress?.trim();
  if (explicit) return explicit;
  const dest = dto.shippingDestination;
  if (!dest) return null;
  return `${dest.street1}, ${dest.city}, ${dest.department} (C.P. ${dest.postalCode})`;
}

export async function executeCreateOrder(
  deps: CreateOrderDeps,
  userId: string,
  dto: CreateOrderDto,
  membershipLevel: string | null,
) {
  const {
    orderModel,
    productModel,
    logger,
    kvCache,
    transactionModel,
    inventorySyncService,
    inventoryOperationsService,
  } = deps;
  if (!dto.items || dto.items.length === 0) {
    throw new BadRequestException("El pedido debe tener al menos un item");
  }

  // HIGH-03: Serialize concurrent order creation per user to close the 3-pending-order TOCTOU window.
  const lockKey = `lock:shop-order:${userId}`;
  await acquireShopOrderLock(kvCache, lockKey);

  try {
    const syncConfig = inventorySyncService
      ? await inventorySyncService.getSyncConfig().catch(() => null)
      : null;
    const holdMinutes =
      syncConfig?.pendingOrderHoldMinutes ?? DEFAULT_HOLD_MINUTES;
    const cutoff = new Date(Date.now() - holdMinutes * 60 * 1000);
    await cancelPendingOrdersOlderThan(orderModel, productModel, cutoff, {
      userId,
      logger,
      transactionModel,
      kvCache,
      inventoryOperationsService,
    });

    const pendingOrdersCount = await orderModel.countDocuments({
      userId,
      status: OrderStatus.PENDING,
    });
    if (pendingOrdersCount >= 3) {
      throw new BadRequestException(
        "Tienes pedidos pendientes de pago. Completa o cancela tus pedidos anteriores antes de crear uno nuevo.",
      );
    }

    const fulfillmentType =
      dto.fulfillmentType ?? OrderFulfillmentType.SHIPPING;

    const verifiedRate = await resolveVerifiedShippingRateForOrder(
      deps,
      userId,
      dto,
      fulfillmentType,
    );

    const branchDto =
      verifiedRate?.branchId && !dto.branchId
        ? { ...dto, branchId: verifiedRate.branchId }
        : dto;
    const selectedBranchCtx = await resolveLiveCheckoutBranch(
      inventorySyncService,
      branchDto,
      fulfillmentType,
    );

    const isMember = isShopMember(membershipLevel);
    const {
      total: itemsSubtotal,
      publicTotal,
      memberDiscount,
      orderItems,
      stockSnapshots,
    } = await processOrderItems(
      productModel,
      dto.items,
      isMember,
      selectedBranchCtx,
    );

    const shippingCost = verifiedRate?.shippingCost ?? 0;
    const total = itemsSubtotal + shippingCost;

    if (!Number.isFinite(total) || total < 0) {
      await rollbackStock(productModel, orderItems);
      throw new BadRequestException("Total de pedido inválido");
    }

    const orderNumber = generateOrderNumber();
    const isFreeOrder = total === 0;
    const order = new orderModel({
      userId,
      orderNumber,
      items: orderItems,
      itemsSubtotal,
      shippingCost,
      total,
      memberDiscount,
      shippingQuoteId: verifiedRate?.quotationId ?? null,
      shippingRateId: verifiedRate?.rateId ?? null,
      carrierName: verifiedRate?.carrierDisplayName ?? null,
      carrierServiceName: verifiedRate?.serviceName ?? null,
      estimatedDeliveryDays: verifiedRate?.estimatedDays ?? null,
      status: isFreeOrder ? OrderStatus.PAID : OrderStatus.PENDING,
      fulfillmentType,
      branchId: selectedBranchCtx?.branchId ?? null,
      branchCode: selectedBranchCtx?.branchCode ?? null,
      branchName: selectedBranchCtx?.branchName ?? null,
      alegraWarehouseId: selectedBranchCtx?.alegraWarehouseId ?? null,
      reservationExpiresAt: isFreeOrder
        ? null
        : new Date(Date.now() + holdMinutes * 60 * 1000),
      alegraStockDeducted: false,
      alegraSyncStatus: OrderAlegraSyncStatus.PENDING,
      shippingAddress: formatFallbackOrderShippingAddress(dto),
      shippingDestination: buildNormalizedShippingDestination(dto),
    });

    let saved: OrderDocument;
    try {
      saved = await order.save();
    } catch (err) {
      await rollbackStock(productModel, orderItems);
      throw err;
    }

    if (isFreeOrder && selectedBranchCtx?.branchId) {
      // Convert branch reservation immediately to physical sold stock for $0 PAID orders.
      await Promise.all(
        orderItems.map((oi) =>
          productModel.updateOne(
            {
              slug: oi.productSlug,
              branchStocks: {
                $elemMatch: {
                  branchId: selectedBranchCtx.branchId,
                  stock: { $gte: oi.quantity },
                  reserved: { $gte: oi.quantity },
                },
              },
            },
            {
              $inc: {
                "branchStocks.$.stock": -oi.quantity,
                "branchStocks.$.reserved": -oi.quantity,
                __v: 1,
              },
            },
          ),
        ),
      );
    }

    await invalidateAllShopCaches(kvCache);
    await recordOrderCreationMovements(
      inventoryOperationsService,
      orderItems,
      selectedBranchCtx,
      { orderNumber, fulfillmentType, isFreeOrder, userId, stockSnapshots },
    );

    // For $0 free orders, deduct directly from Alegra and trigger logistics workflow
    if (isFreeOrder) {
      await deductFreeOrderFromAlegra(
        deps,
        saved,
        orderItems,
        selectedBranchCtx,
        orderNumber,
      );
      if (deps.logisticsService) {
        await deps.logisticsService.onShopOrderPaid(saved).catch(() => {});
      }
    }

    logger.log(
      `Order created: ${orderNumber} user=${maskUserId(userId)} branch=${sanitizeForLog(selectedBranchCtx?.branchCode ?? "default")} total=${maskAmount(total)} shipping=${maskAmount(shippingCost)} publicTotal=${maskAmount(publicTotal)} discount=${maskAmount(memberDiscount)} member=${isMember}`,
    );

    return {
      orderNumber: saved.orderNumber,
      itemsSubtotal,
      shippingCost,
      total: saved.total,
      memberDiscount: saved.memberDiscount,
      carrierName: saved.carrierName ?? null,
      carrierServiceName: saved.carrierServiceName ?? null,
      estimatedDeliveryDays: saved.estimatedDeliveryDays ?? null,
      status: saved.status,
      fulfillmentType: saved.fulfillmentType ?? fulfillmentType,
      branchId: saved.branchId ?? null,
      branchName: saved.branchName ?? null,
      reservationExpiresAt: saved.reservationExpiresAt ?? null,
      requiresPayment: saved.status === OrderStatus.PENDING,
    };
  } finally {
    if (kvCache) {
      await kvCache.delete(lockKey, true).catch(() => {});
    }
  }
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

  if (inventoryOperationsService) {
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
          referenceId: orderNumber,
          alegraSynced: false,
          notes: "Reserva liberada por cancelación del cliente",
          actorId: userId,
        });
      }),
    );
  }

  logger.log(
    `Order cancelled: ${sanitizeForLog(orderNumber)} user=${maskUserId(userId)}`,
  );

  return { message: "Pedido cancelado exitosamente" };
}
