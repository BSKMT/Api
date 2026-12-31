import { Injectable, Logger, OnModuleInit, Optional } from "@nestjs/common";
import { InjectModel } from "@nestjs/mongoose";
import { Model } from "mongoose";
import { KvCacheService } from "../kv/kv-cache.service";
import { Product, ProductDocument } from "./schemas/product.schema";
import {
  Order,
  OrderAlegraSyncStatus,
  OrderDocument,
  OrderStatus,
} from "./schemas/order.schema";
import { InventorySyncService } from "../inventory/inventory-sync.service";
import { InventoryOperationsService } from "../inventory/inventory-operations.service";
import { LogisticsService } from "../logistics/logistics.service";
import {
  WishlistItem,
  WishlistItemDocument,
} from "./schemas/wishlist-item.schema";
import {
  Transaction,
  TransactionDocument,
} from "../payments/schemas/transaction.schema";
import { CreateOrderDto } from "./dto/create-order.dto";
import {
  queryPublicProductBySlug,
  queryPublicProducts,
  queryUpcomingReleases,
} from "./shop-catalog.helpers";
import {
  executeCreateOrder,
  executeCancelOrder,
  cancelPendingOrdersOlderThan,
} from "./shop-order.helpers";
import { executeLinkOrderPayment } from "./shop-payment-link.helpers";
import {
  executeAddToWishlist,
  executeRemoveFromWishlist,
} from "./shop-wishlist.helpers";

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
    @Optional()
    private readonly logisticsService?: LogisticsService,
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
    return queryPublicProducts(
      this.productModel,
      this.kvCache,
      limit,
      featuredOnly,
      collection,
    );
  }

  async getUpcomingReleases(limit = 10): Promise<ProductDocument[]> {
    return queryUpcomingReleases(this.productModel, this.kvCache, limit);
  }

  async getProductBySlug(slug: string): Promise<ProductDocument | null> {
    return queryPublicProductBySlug(this.productModel, this.kvCache, slug);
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
        logisticsService: this.logisticsService,
      },
      userId,
      dto,
      membershipLevel,
    );
  }

  async linkOrderPayment(
    orderNumber: string,
    transactionReference: string,
    expectedUserId?: string,
  ): Promise<OrderDocument> {
    return executeLinkOrderPayment(
      {
        orderModel: this.orderModel,
        productModel: this.productModel,
        kvCache: this.kvCache,
        logger: this.logger,
        inventoryOperationsService: this.inventoryOperationsService,
        logisticsService: this.logisticsService,
      },
      orderNumber,
      transactionReference,
      expectedUserId,
    );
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
