import {
  BadRequestException,
  ConflictException,
  Logger,
  NotFoundException,
} from "@nestjs/common";
import { Model } from "mongoose";
import { OrderDocument, OrderStatus } from "./schemas/order.schema";
import { ProductDocument } from "./schemas/product.schema";
import type { TransactionDocument } from "../payments/schemas/transaction.schema";
import type { KvCacheService } from "../kv/kv-cache.service";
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
} from "./shop.helpers";

const SHOP_ORDER_LOCK_TTL_SECONDS = 60;
const SHOP_ORDER_LOCK_WINDOW_MS = 15_000;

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

export async function cancelPendingOrdersOlderThan(
  orderModel: Model<OrderDocument>,
  productModel: Model<ProductDocument>,
  cutoff: Date,
  userId?: string,
  logger?: Logger,
  transactionModel?: Model<TransactionDocument>,
): Promise<number> {
  const log = logger ?? new Logger("ShopOrderHelpers");
  const filter: Record<string, unknown> = {
    status: OrderStatus.PENDING,
    createdAt: { $lt: cutoff },
  };
  if (userId) filter.userId = userId;

  const staleOrders = await orderModel.find(filter).limit(200);
  const cancellationResults = await Promise.all(
    staleOrders.map(async (stale) => {
      const updated = await orderModel.findOneAndUpdate(
        { _id: stale._id, status: OrderStatus.PENDING },
        { $set: { status: OrderStatus.CANCELLED } },
        { new: true },
      );
      if (updated) {
        await restoreOrderStock(
          productModel,
          updated,
          log,
          updated.orderNumber,
        );
        await voidPendingShopTransactions(
          transactionModel,
          updated.orderNumber,
          log,
        );
        return 1;
      }
      return 0;
    }),
  );
  return cancellationResults.reduce<number>((acc, curr) => acc + curr, 0);
}

export interface CreateOrderDeps {
  orderModel: Model<OrderDocument>;
  productModel: Model<ProductDocument>;
  logger: Logger;
  kvCache?: KvCacheService;
  transactionModel?: Model<TransactionDocument>;
}

export async function executeCreateOrder(
  deps: CreateOrderDeps,
  userId: string,
  dto: CreateOrderDto,
  membershipLevel: string | null,
) {
  const { orderModel, productModel, logger, kvCache, transactionModel } = deps;
  if (!dto.items || dto.items.length === 0) {
    throw new BadRequestException("El pedido debe tener al menos un item");
  }

  // HIGH-03: Serialize concurrent order creation per user to close the 3-pending-order TOCTOU window.
  const lockKey = `lock:shop-order:${userId}`;
  if (kvCache) {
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

  try {
    const cutoff = new Date(Date.now() - 60 * 60 * 1000);
    await cancelPendingOrdersOlderThan(
      orderModel,
      productModel,
      cutoff,
      userId,
      logger,
      transactionModel,
    );

    const pendingOrdersCount = await orderModel.countDocuments({
      userId,
      status: OrderStatus.PENDING,
    });
    if (pendingOrdersCount >= 3) {
      throw new BadRequestException(
        "Tienes pedidos pendientes de pago. Completa o cancela tus pedidos anteriores antes de crear uno nuevo.",
      );
    }

    const isMember = isShopMember(membershipLevel);
    const { total, publicTotal, memberDiscount, orderItems } =
      await processOrderItems(productModel, dto.items, isMember);

    if (!Number.isFinite(total) || total < 0) {
      await rollbackStock(productModel, orderItems);
      throw new BadRequestException("Total de pedido inválido");
    }

    const orderNumber = generateOrderNumber();
    const order = new orderModel({
      userId,
      orderNumber,
      items: orderItems,
      total,
      memberDiscount,
      status: total === 0 ? OrderStatus.PAID : OrderStatus.PENDING,
      shippingAddress: dto.shippingAddress ?? null,
    });

    let saved: OrderDocument;
    try {
      saved = await order.save();
    } catch (err) {
      await rollbackStock(productModel, orderItems);
      throw err;
    }

    logger.log(
      `Order created: ${orderNumber} user=${maskUserId(userId)} total=${maskAmount(total)} publicTotal=${maskAmount(publicTotal)} discount=${maskAmount(memberDiscount)} member=${isMember}`,
    );

    return {
      orderNumber: saved.orderNumber,
      total: saved.total,
      memberDiscount: saved.memberDiscount,
      status: saved.status,
      requiresPayment: saved.status === OrderStatus.PENDING,
    };
  } finally {
    if (kvCache) {
      await kvCache.delete(lockKey, true).catch(() => {});
    }
  }
}

export async function executeCancelOrder(
  orderModel: Model<OrderDocument>,
  productModel: Model<ProductDocument>,
  userId: string,
  orderNumber: string,
  logger: Logger,
  transactionModel?: Model<TransactionDocument>,
): Promise<{ message: string }> {
  const order = await orderModel.findOneAndUpdate(
    { userId, orderNumber, status: OrderStatus.PENDING },
    { $set: { status: OrderStatus.CANCELLED } },
    { new: true },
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

  await restoreOrderStock(productModel, order, logger, orderNumber);
  await voidPendingShopTransactions(transactionModel, orderNumber, logger);
  logger.log(
    `Order cancelled: ${sanitizeForLog(orderNumber)} user=${maskUserId(userId)}`,
  );

  return { message: "Pedido cancelado exitosamente" };
}
