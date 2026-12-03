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
import { Order, OrderDocument, OrderStatus } from "./schemas/order.schema";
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

    const result = await this.productModel
      .find(filter)
      .sort({ featured: -1, createdAt: -1 })
      .limit(limit)
      .lean();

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

    const result = await this.productModel
      .find({
        status: ProductStatus.PUBLISHED,
        $or: [{ isNewProduct: true }, { isNew: true }],
      })
      .sort({ createdAt: -1 })
      .limit(limit)
      .lean();

    await this.kvCache.set(cacheKey, result, 300);
    return result;
  }

  async getProductBySlug(slug: string): Promise<ProductDocument | null> {
    const cacheKey = `shop:product:${slug}`;
    const cached = await this.kvCache.get<ProductDocument>(cacheKey);
    if (cached) return cached;

    const result = await this.productModel
      .findOne({ slug, status: ProductStatus.PUBLISHED })
      .lean();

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
      },
      { new: true },
    );

    if (!order) {
      throw new NotFoundException(
        "Pedido no encontrado o ya no está pendiente de pago",
      );
    }

    this.logger.log(
      `Order payment linked: ${sanitizeForLog(orderNumber)} ref=${maskReference(transactionReference)}`,
    );

    return order;
  }

  async getMyOrders(userId: string): Promise<OrderDocument[]> {
    return this.orderModel
      .find({ userId })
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
      this.orderModel,
      this.productModel,
      userId,
      orderNumber,
      this.logger,
      this.transactionModel,
    );
  }

  async expireStalePendingOrders(maxAgeMinutes = 60): Promise<number> {
    const cutoff = new Date(Date.now() - maxAgeMinutes * 60 * 1000);
    return cancelPendingOrdersOlderThan(
      this.orderModel,
      this.productModel,
      cutoff,
      undefined,
      this.logger,
      this.transactionModel,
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
