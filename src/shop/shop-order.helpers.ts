import { BadRequestException } from "@nestjs/common";
import {
  OrderAlegraSyncStatus,
  OrderDocument,
  OrderFulfillmentType,
  OrderStatus,
} from "./schemas/order.schema";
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
} from "./shop.helpers";
import { cancelPendingOrdersOlderThan } from "./shop-order-cancel.helpers";
import {
  DEFAULT_HOLD_MINUTES,
  acquireShopOrderLock,
  buildNormalizedShippingDestination,
  convertFreeOrderBranchReservation,
  deductFreeOrderFromAlegra,
  formatFallbackOrderShippingAddress,
  recordOrderCreationMovements,
  resolveLiveCheckoutBranch,
  resolveVerifiedShippingRateForOrder,
  type CreateOrderDeps,
} from "./shop-order-create-support.helpers";

export {
  cancelPendingOrdersOlderThan,
  executeCancelOrder,
  type CancelOrderDeps,
  type CancelPendingOrdersOptions,
} from "./shop-order-cancel.helpers";
export type { CreateOrderDeps } from "./shop-order-create-support.helpers";

async function prepareUserOrderQuota(
  deps: CreateOrderDeps,
  userId: string,
): Promise<number> {
  const {
    orderModel,
    productModel,
    logger,
    kvCache,
    transactionModel,
    inventorySyncService,
    inventoryOperationsService,
  } = deps;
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
  return holdMinutes;
}

async function claimShippingAndSaveOrder(
  deps: CreateOrderDeps,
  params: {
    userId: string;
    dto: CreateOrderDto;
    membershipLevel: string | null;
    fulfillmentType: OrderFulfillmentType;
    holdMinutes: number;
    orderNumber: string;
    verifiedRate: Awaited<
      ReturnType<typeof resolveVerifiedShippingRateForOrder>
    >;
    selectedBranchCtx: Awaited<ReturnType<typeof resolveLiveCheckoutBranch>>;
    priced: Awaited<ReturnType<typeof processOrderItems>>;
    shippingCost: number;
    total: number;
  },
): Promise<OrderDocument> {
  const { orderModel, productModel, logisticsService } = deps;
  const {
    userId,
    dto,
    membershipLevel,
    fulfillmentType,
    holdMinutes,
    orderNumber,
    verifiedRate,
    selectedBranchCtx,
    priced,
    shippingCost,
    total,
  } = params;

  if (fulfillmentType === OrderFulfillmentType.SHIPPING && logisticsService) {
    try {
      await logisticsService.claimOrVerifyCheckoutShipping({
        userId,
        orderNumber,
        verifiedRate,
        items: priced.orderItems,
        itemsSubtotal: priced.total,
        requiresShipping: priced.requiresShipping,
        allFreeShipping: priced.allFreeShipping,
        membershipLevel,
      });
    } catch (err) {
      await rollbackStock(productModel, priced.orderItems);
      throw err;
    }
  }

  const isFreeOrder = total === 0;
  const order = new orderModel({
    userId,
    orderNumber,
    items: priced.orderItems,
    itemsSubtotal: priced.total,
    shippingCost,
    total,
    memberDiscount: priced.memberDiscount,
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

  try {
    return await order.save();
  } catch (err) {
    await rollbackStock(productModel, priced.orderItems);
    if (verifiedRate && logisticsService) {
      await logisticsService.releaseCheckoutQuotation(
        verifiedRate.quotationId,
        orderNumber,
      );
    }
    throw err;
  }
}

async function finalizeCreatedOrderSideEffects(
  deps: CreateOrderDeps,
  params: {
    saved: OrderDocument;
    orderNumber: string;
    userId: string;
    isFreeOrder: boolean;
    fulfillmentType: OrderFulfillmentType;
    selectedBranchCtx: Awaited<ReturnType<typeof resolveLiveCheckoutBranch>>;
    priced: Awaited<ReturnType<typeof processOrderItems>>;
  },
): Promise<void> {
  const {
    saved,
    orderNumber,
    userId,
    isFreeOrder,
    fulfillmentType,
    selectedBranchCtx,
    priced,
  } = params;

  if (isFreeOrder && selectedBranchCtx?.branchId) {
    await convertFreeOrderBranchReservation(
      deps.productModel,
      priced.orderItems,
      selectedBranchCtx.branchId,
    );
  }

  await invalidateAllShopCaches(deps.kvCache);
  await recordOrderCreationMovements(
    deps.inventoryOperationsService,
    priced.orderItems,
    selectedBranchCtx,
    {
      orderNumber,
      fulfillmentType,
      isFreeOrder,
      userId,
      stockSnapshots: priced.stockSnapshots,
    },
  );

  // For $0 free orders, deduct directly from Alegra and trigger logistics workflow
  if (isFreeOrder) {
    await deductFreeOrderFromAlegra(
      deps,
      saved,
      priced.orderItems,
      selectedBranchCtx,
      orderNumber,
    );
    await deps.logisticsService?.onShopOrderPaid(saved).catch(() => {});
  }
}

export async function executeCreateOrder(
  deps: CreateOrderDeps,
  userId: string,
  dto: CreateOrderDto,
  membershipLevel: string | null,
) {
  if (!dto.items || dto.items.length === 0) {
    throw new BadRequestException("El pedido debe tener al menos un item");
  }

  // HIGH-03: Serialize concurrent order creation per user to close the 3-pending-order TOCTOU window.
  const lockKey = `lock:shop-order:${userId}`;
  await acquireShopOrderLock(deps.kvCache, lockKey);

  try {
    const holdMinutes = await prepareUserOrderQuota(deps, userId);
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
      deps.inventorySyncService,
      branchDto,
      fulfillmentType,
    );

    const isMember = isShopMember(membershipLevel);
    const priced = await processOrderItems(
      deps.productModel,
      dto.items,
      isMember,
      selectedBranchCtx,
    );
    const shippingCost = verifiedRate?.shippingCost ?? 0;
    const total = priced.total + shippingCost;
    if (!Number.isFinite(total) || total < 0) {
      await rollbackStock(deps.productModel, priced.orderItems);
      throw new BadRequestException("Total de pedido inválido");
    }

    const orderNumber = generateOrderNumber();
    const saved = await claimShippingAndSaveOrder(deps, {
      userId,
      dto,
      membershipLevel,
      fulfillmentType,
      holdMinutes,
      orderNumber,
      verifiedRate,
      selectedBranchCtx,
      priced,
      shippingCost,
      total,
    });

    await finalizeCreatedOrderSideEffects(deps, {
      saved,
      orderNumber,
      userId,
      isFreeOrder: total === 0,
      fulfillmentType,
      selectedBranchCtx,
      priced,
    });

    deps.logger.log(
      `Order created: ${orderNumber} user=${maskUserId(userId)} branch=${sanitizeForLog(selectedBranchCtx?.branchCode ?? "default")} total=${maskAmount(total)} shipping=${maskAmount(shippingCost)} publicTotal=${maskAmount(priced.publicTotal)} discount=${maskAmount(priced.memberDiscount)} member=${isMember}`,
    );

    return {
      orderNumber: saved.orderNumber,
      itemsSubtotal: priced.total,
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
    await deps.kvCache?.delete(lockKey, true).catch(() => {});
  }
}
