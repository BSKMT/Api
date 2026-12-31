import { BadRequestException, ConflictException, Logger } from "@nestjs/common";
import { Model } from "mongoose";
import {
  OrderAlegraSyncStatus,
  OrderDocument,
  OrderFulfillmentType,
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
import { CreateOrderDto } from "./dto/create-order.dto";
import type { SelectedOrderBranchContext } from "./shop.helpers";

const SHOP_ORDER_LOCK_TTL_SECONDS = 60;
const SHOP_ORDER_LOCK_WINDOW_MS = 15_000;
export const DEFAULT_HOLD_MINUTES = 30;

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

export async function acquireShopOrderLock(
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

export async function resolveLiveCheckoutBranch(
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

export async function convertFreeOrderBranchReservation(
  productModel: Model<ProductDocument>,
  orderItems: OrderDocument["items"],
  branchId: string,
): Promise<void> {
  // Convert branch reservation immediately to physical sold stock for $0 PAID orders.
  await Promise.all(
    orderItems.map((oi) =>
      productModel.updateOne(
        {
          slug: oi.productSlug,
          branchStocks: {
            $elemMatch: {
              branchId,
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

export async function recordOrderCreationMovements(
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

export async function deductFreeOrderFromAlegra(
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

export async function resolveVerifiedShippingRateForOrder(
  deps: CreateOrderDeps,
  userId: string,
  dto: CreateOrderDto,
  fulfillmentType: OrderFulfillmentType,
): Promise<VerifiedCheckoutRate | null> {
  if (
    fulfillmentType !== OrderFulfillmentType.SHIPPING ||
    !deps.logisticsService
  ) {
    return null;
  }
  const hasQuote = Boolean(dto.shippingQuoteId);
  const hasRate = Boolean(dto.shippingRateId);
  if (hasQuote !== hasRate) {
    throw new BadRequestException(
      "Debes enviar tanto la cotización como la tarifa de envío seleccionadas.",
    );
  }
  if (!hasQuote || !hasRate) {
    return null;
  }
  const verifiedRate = await deps.logisticsService.validateCheckoutRate(
    userId,
    dto.shippingQuoteId!,
    dto.shippingRateId!,
    dto.shippingDestination?.postalCode ?? null,
    { requirePostalMatch: true },
  );
  if (
    verifiedRate.branchId &&
    dto.branchId &&
    dto.branchId !== verifiedRate.branchId
  ) {
    throw new BadRequestException(
      "La sucursal seleccionada no coincide con el origen de la cotización de envío.",
    );
  }
  return verifiedRate;
}

export function buildNormalizedShippingDestination(dto: CreateOrderDto) {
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

export function formatFallbackOrderShippingAddress(
  dto: CreateOrderDto,
): string | null {
  const explicit = dto.shippingAddress?.trim();
  if (explicit) return explicit;
  const dest = dto.shippingDestination;
  if (!dest) return null;
  return `${dest.street1}, ${dest.city}, ${dest.department} (C.P. ${dest.postalCode})`;
}
