import {
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
  Optional,
} from "@nestjs/common";
import { InjectModel } from "@nestjs/mongoose";
import { Model } from "mongoose";
import { KvCacheService } from "../kv/kv-cache.service";
import {
  Product,
  ProductDocument,
  ProductStatus,
} from "./schemas/product.schema";
import {
  Order,
  OrderAlegraSyncStatus,
  OrderDocument,
  OrderStatus,
} from "./schemas/order.schema";
import { InventorySyncService } from "../inventory/inventory-sync.service";
import { InventoryOperationsService } from "../inventory/inventory-operations.service";
import {
  InventoryEntityType,
  InventoryMovementType,
  InventoryReferenceType,
} from "../inventory/schemas/inventory-movement.schema";
import { invalidateAllShopCaches } from "../inventory/inventory-stock.helpers";
import {
  WishlistItem,
  WishlistItemDocument,
} from "./schemas/wishlist-item.schema";
import {
  Transaction,
  TransactionDocument,
} from "../payments/schemas/transaction.schema";
import { maskReference, sanitizeForLog } from "../common/utils/log-redact.util";
import { CreateOrderDto } from "./dto/create-order.dto";
import {
  executeCreateOrder,
  executeCancelOrder,
  cancelPendingOrdersOlderThan,
} from "./shop-order.helpers";
import {
  executeAddToWishlist,
  executeRemoveFromWishlist,
} from "./shop-wishlist.helpers";

const PUBLIC_PRODUCT_PROJECTION =
  "-unitCost -alegraItemId -alegraSyncStatus -alegraLastSyncedAt -alegraLastSyncError -lowStockThreshold -trackInventory -allowBackorder";

function sanitizePublicProduct(product: ProductDocument): ProductDocument {
  const {
    unitCost: _unitCost,
    alegraItemId: _alegraItemId,
    alegraSyncStatus: _alegraSyncStatus,
    alegraLastSyncedAt: _alegraLastSyncedAt,
    alegraLastSyncError: _alegraLastSyncError,
    lowStockThreshold: _lowStockThreshold,
    trackInventory: _trackInventory,
    allowBackorder: _allowBackorder,
    branchStocks,
    ...rest
  } = product as unknown as Record<string, unknown>;

  const safeBranchStocks = Array.isArray(branchStocks)
    ? (branchStocks as Array<Record<string, unknown>>).map((bs) => ({
        branchId: bs.branchId,
        branchCode: bs.branchCode,
        branchName: bs.branchName,
        available: typeof bs.available === "number" ? bs.available : 0,
      }))
    : [];

  return {
    ...rest,
    branchStocks: safeBranchStocks,
  } as unknown as ProductDocument;
}

@Injectable()
export class ShopService implements OnModuleInit {
  private readonly logger = new Logger(ShopService.name);

  constructor(
    @InjectModel(Product.name)
    private readonly productModel: Model<ProductDocument>,
    @InjectModel(Order.name)
    private readonly orderModel: Model<OrderDocument>,
    @InjectModel(WishlistItem.name)
    private readonly wishlistModel: Model<WishlistItemDocument>,
    private readonly kvCache: KvCacheService,
    @Optional()
    @InjectModel(Transaction.name)
    private readonly transactionModel?: Model<TransactionDocument>,
    @Optional()
    private readonly inventorySyncService?: InventorySyncService,
    @Optional()
    private readonly inventoryOperationsService?: InventoryOperationsService,
  ) {}

  async onModuleInit(): Promise<void> {
    try {
      const [colResult, newResult] = await Promise.all([
        this.productModel.updateMany(
          { collection: { $exists: true } },
          { $rename: { collection: "collectionName" } },
        ),
        this.productModel.updateMany(
          { isNew: { $exists: true } },
          { $rename: { isNew: "isNewProduct" } },
        ),
      ]);
      if (colResult.modifiedCount > 0 || newResult.modifiedCount > 0) {
        this.logger.log(
          `[Mongoose Schema Migration] Migrated legacy product keys (collections: ${colResult.modifiedCount}, isNew: ${newResult.modifiedCount})`,
        );
      }
    } catch (err) {
      this.logger.warn(
        `[Mongoose Schema Migration] Non-fatal legacy product keys check: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  async getProducts(
    limit = 20,
    featuredOnly = false,
    collection?: string,
  ): Promise<ProductDocument[]> {
    const cleanCollection =
      collection && /^[a-zA-Z0-9 _-]{1,64}$/.test(collection.trim())
        ? collection.trim()
        : undefined;
    const cacheKey = `shop:products:${limit}:${featuredOnly}:${cleanCollection ?? ""}`;
    if (!collection || cleanCollection) {
      const cached = await this.kvCache.get<ProductDocument[]>(cacheKey);
      if (cached) return cached;
    }

    const filter: Record<string, unknown> = { status: ProductStatus.PUBLISHED };
    if (featuredOnly) filter.featured = true;
    if (collection) {
      filter.$or = [{ collectionName: collection }, { collection: collection }];
    }

    const rawResult = await this.productModel
      .find(filter)
      .select(PUBLIC_PRODUCT_PROJECTION)
      .sort({ featured: -1, createdAt: -1 })
      .limit(limit)
      .lean();
    const result = rawResult.map((p) => sanitizePublicProduct(p));

    // M-11: Avoid KV cache key explosion by only caching valid collections with results (or unfiltered listings).
    if (!collection || (cleanCollection && result.length > 0)) {
      await this.kvCache.set(cacheKey, result, 300);
    }
    return result;
  }

  async getUpcomingReleases(limit = 10): Promise<ProductDocument[]> {
    const cacheKey = `shop:upcoming:${limit}`;
    const cached = await this.kvCache.get<ProductDocument[]>(cacheKey);
    if (cached) return cached;

    const rawResult = await this.productModel
      .find({
        status: ProductStatus.PUBLISHED,
        $or: [{ isNewProduct: true }, { isNew: true }],
      })
      .select(PUBLIC_PRODUCT_PROJECTION)
      .sort({ createdAt: -1 })
      .limit(limit)
      .lean();
    const result = rawResult.map((p) => sanitizePublicProduct(p));

    await this.kvCache.set(cacheKey, result, 300);
    return result;
  }

  async getProductBySlug(slug: string): Promise<ProductDocument | null> {
    const cacheKey = `shop:product:${slug}`;
    const cached = await this.kvCache.get<ProductDocument>(cacheKey);
    if (cached) return cached;

    const rawResult = await this.productModel
      .findOne({ slug, status: ProductStatus.PUBLISHED })
      .select(PUBLIC_PRODUCT_PROJECTION)
      .lean();
    const result = rawResult ? sanitizePublicProduct(rawResult) : null;

    if (result) await this.kvCache.set(cacheKey, result, 300);
    return result;
  }

  async createOrder(
    userId: string,
    dto: CreateOrderDto,
    membershipLevel: string | null = null,
  ) {
    return executeCreateOrder(
      {
        orderModel: this.orderModel,
        productModel: this.productModel,
        logger: this.logger,
        kvCache: this.kvCache,
        transactionModel: this.transactionModel,
        inventorySyncService: this.inventorySyncService,
        inventoryOperationsService: this.inventoryOperationsService,
      },
      userId,
      dto,
      membershipLevel,
    );
  }

  async linkOrderPayment(
    orderNumber: string,
    transactionReference: string,
  ): Promise<OrderDocument> {
    const order = await this.orderModel.findOneAndUpdate(
      { orderNumber, status: OrderStatus.PENDING },
      {
        transactionReference,
        status: OrderStatus.PAID,
        reservationExpiresAt: null,
      },
      { returnDocument: "after" },
    );

    if (!order) {
      throw new NotFoundException(
        "Pedido no encontrado o ya no está pendiente de pago",
      );
    }

    // Convert branch reservation (reserved -> physical stock sold) with non-negative preconditions
    await Promise.all(
      order.items.map(async (item) => {
        const targetBranchId = item.branchId ?? order.branchId ?? null;
        let previousStock = 0;
        let newStock = 0;
        if (targetBranchId) {
          const updatedProduct = await this.productModel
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
          if (entry) {
            newStock = entry.stock;
            previousStock = entry.stock + item.quantity;
          }
        }
        if (this.inventoryOperationsService) {
          await this.inventoryOperationsService.recordMovement({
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
            previousStock,
            newStock,
            referenceType: InventoryReferenceType.ORDER,
            referenceId: orderNumber,
            alegraSynced: false,
            notes: `Pago aprobado (${transactionReference})`,
            actorId: order.userId,
          });
        }
      }),
    );

    await invalidateAllShopCaches(this.kvCache);

    this.logger.log(
      `Order payment linked: ${sanitizeForLog(orderNumber)} ref=${maskReference(transactionReference)}`,
    );

    return order;
  }

  async markOrderAlegraSynced(
    orderNumber: string,
    status: OrderAlegraSyncStatus,
  ): Promise<void> {
    await this.orderModel.updateOne(
      { orderNumber },
      {
        $set: {
          alegraStockDeducted:
            status === OrderAlegraSyncStatus.INVOICED ||
            status === OrderAlegraSyncStatus.ADJUSTED,
          alegraSyncStatus: status,
        },
      },
    );
  }

  async getProductsBySlugs(slugs: string[]): Promise<ProductDocument[]> {
    if (!slugs || slugs.length === 0) return [];
    return this.productModel.find({ slug: { $in: slugs } }).lean();
  }

  async getMyOrders(userId: string): Promise<OrderDocument[]> {
    return this.orderModel
      .find({ userId })
      .select(
        "-alegraWarehouseId -alegraStockDeducted -alegraSyncStatus -items.alegraItemId -items.alegraWarehouseId",
      )
      .sort({ createdAt: -1 })
      .limit(200)
      .lean();
  }

  async getOrderByOrderNumber(
    orderNumber: string,
    userId?: string,
    mustBePending = false,
  ): Promise<OrderDocument | null> {
    const filter: Record<string, unknown> = { orderNumber };
    if (userId) filter.userId = userId;
    if (mustBePending) filter.status = OrderStatus.PENDING;
    return this.orderModel.findOne(filter).lean();
  }

  async cancelOrder(
    userId: string,
    orderNumber: string,
  ): Promise<{ message: string }> {
    return executeCancelOrder(
      {
        orderModel: this.orderModel,
        productModel: this.productModel,
        logger: this.logger,
        transactionModel: this.transactionModel,
        kvCache: this.kvCache,
        inventoryOperationsService: this.inventoryOperationsService,
      },
      userId,
      orderNumber,
    );
  }

  async expireStalePendingOrders(maxAgeMinutes?: number): Promise<number> {
    let effectiveMinutes = maxAgeMinutes ?? 30;
    if (maxAgeMinutes === undefined && this.inventorySyncService) {
      const cfg = await this.inventorySyncService
        .getSyncConfig()
        .catch(() => null);
      if (cfg?.pendingOrderHoldMinutes) {
        effectiveMinutes = cfg.pendingOrderHoldMinutes;
      }
    }
    const cutoff = new Date(Date.now() - effectiveMinutes * 60 * 1000);
    return cancelPendingOrdersOlderThan(
      this.orderModel,
      this.productModel,
      cutoff,
      {
        logger: this.logger,
        transactionModel: this.transactionModel,
        kvCache: this.kvCache,
        inventoryOperationsService: this.inventoryOperationsService,
      },
    );
  }

  async getWishlist(userId: string): Promise<WishlistItemDocument[]> {
    return this.wishlistModel
      .find({ userId })
      .sort({ createdAt: -1 })
      .limit(200)
      .lean();
  }

  async addToWishlist(
    userId: string,
    productSlug: string,
  ): Promise<WishlistItemDocument> {
    return executeAddToWishlist(
      this.productModel,
      this.wishlistModel,
      userId,
      productSlug,
    );
  }

  async removeFromWishlist(
    userId: string,
    productSlug: string,
  ): Promise<{ message: string }> {
    return executeRemoveFromWishlist(this.wishlistModel, userId, productSlug);
  }
}
