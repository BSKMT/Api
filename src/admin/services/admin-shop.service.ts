import {
  Injectable,
  Logger,
  NotFoundException,
  ConflictException,
  BadRequestException,
  Optional,
} from "@nestjs/common";
import { InjectModel } from "@nestjs/mongoose";
import { Model } from "mongoose";
import { KvCacheService } from "../../kv/kv-cache.service";
import { InventorySyncService } from "../../inventory/inventory-sync.service";
import { InventoryBranchesService } from "../../inventory/inventory-branches.service";
import { LogisticsService } from "../../logistics/logistics.service";
import { normalizeBranchStockEntry } from "../../inventory/inventory-stock.helpers";
import {
  Product,
  ProductDocument,
  ProductStatus,
} from "../../shop/schemas/product.schema";
import {
  Order,
  OrderDocument,
  OrderFulfillmentType,
  OrderStatus,
} from "../../shop/schemas/order.schema";
import { User, UserDocument } from "../../users/schemas/user.schema";
import { CreateProductDto } from "../dto/create-product.dto";
import { UpdateProductDto } from "../dto/update-product.dto";
import { UpdateOrderStatusDto } from "../dto/update-order-status.dto";
import { ensureString } from "../../common/utils/sanitize-query.util";
import { sanitizeForLog } from "../../common/utils/log-redact.util";
import {
  clampPagination,
  invalidateProductCacheHelper,
  executeUpdateOrderStatus,
  type AdminListProductsFilters,
} from "./admin-shop.helpers";

@Injectable()
export class AdminShopService {
  private readonly logger = new Logger(AdminShopService.name);

  constructor(
    @InjectModel(Product.name)
    private readonly productModel: Model<ProductDocument>,
    @InjectModel(Order.name)
    private readonly orderModel: Model<OrderDocument>,
    @InjectModel(User.name)
    private readonly userModel: Model<UserDocument>,
    private readonly kvCache: KvCacheService,
    @Optional() private readonly inventorySyncService?: InventorySyncService,
    @Optional() private readonly branchesService?: InventoryBranchesService,
    @Optional() private readonly logisticsService?: LogisticsService,
  ) {}

  async listProducts(filters: AdminListProductsFilters) {
    const filter: Record<string, unknown> = {};
    const status = ensureString(filters.status);
    const collection = ensureString(
      filters.collectionName ?? filters.collection,
    );
    if (status) filter.status = status;
    if (collection) {
      filter.$or = [{ collectionName: collection }, { collection: collection }];
    }

    const { limit, page, skip } = clampPagination(filters.limit, filters.page);

    const [items, total] = await Promise.all([
      this.productModel
        .find(filter)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      this.productModel.countDocuments(filter),
    ]);

    return {
      items,
      total,
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    };
  }

  async getProduct(slug: string): Promise<ProductDocument> {
    const product = await this.productModel.findOne({ slug }).lean();
    if (!product) {
      throw new NotFoundException("Producto no encontrado");
    }
    return product;
  }

  async createProduct(
    dto: CreateProductDto,
    actorId = "",
  ): Promise<ProductDocument> {
    const existing = await this.productModel.findOne({ slug: dto.slug });
    if (existing) {
      throw new ConflictException("Ya existe un producto con ese slug");
    }

    const collectionName = dto.collectionName ?? dto.collection ?? "General";
    const isNewProduct = dto.isNewProduct ?? dto.isNew ?? false;
    const initialStock = dto.stock ?? 0;

    let initialBranchStocks: unknown[] = [];
    if (this.branchesService) {
      const defBranch = await this.branchesService
        .getDefaultBranch()
        .catch(() => null);
      if (defBranch) {
        initialBranchStocks = [
          normalizeBranchStockEntry(
            defBranch,
            initialStock,
            0,
            dto.lowStockThreshold ?? 3,
          ),
        ];
      }
    }

    const createPayload: Record<string, unknown> = { ...dto };
    delete createPayload.syncToAlegra;

    const created = (
      await this.productModel.insertMany([
        {
          ...createPayload,
          collectionName,
          isNewProduct,
          sku: dto.sku?.trim() || dto.slug.slice(0, 45),
          barcode: dto.barcode?.trim() || null,
          unitCost: dto.unitCost ?? 0,
          lowStockThreshold: dto.lowStockThreshold ?? 3,
          status: dto.status ?? ProductStatus.DRAFT,
          stock: initialStock,
          branchStocks: initialBranchStocks,
          memberDiscountPercent: dto.memberDiscountPercent ?? 15,
          featured: dto.featured ?? true,
        },
      ])
    )[0] as unknown as ProductDocument;

    this.logger.log(
      `Product created: slug=${sanitizeForLog(dto.slug)} actor=${sanitizeForLog(actorId || "unknown")}`,
    );

    if (dto.syncToAlegra !== false && this.inventorySyncService) {
      const cfg = await this.inventorySyncService
        .getSyncConfig()
        .catch(() => null);
      if (cfg?.syncEnabled && cfg.autoSyncProductsToAlegra) {
        await this.inventorySyncService
          .syncProductToAlegra(dto.slug)
          .catch(() => {});
      }
    }

    await invalidateProductCacheHelper(this.kvCache);
    return (
      (await this.productModel.findOne({ slug: dto.slug }).lean()) ?? created
    );
  }

  private buildProductUpdateFields(
    existing: Product,
    dto: UpdateProductDto,
  ): Record<string, unknown> {
    const updateFields: Record<string, unknown> = { ...dto };
    delete updateFields._id;
    delete updateFields.slug;
    delete updateFields.syncToAlegra;

    // Prevent bypassing multi-branch inventory kardex / Alegra sync via raw catalog PUT.
    const hasBranchStocks =
      Array.isArray(existing.branchStocks) && existing.branchStocks.length > 0;
    if (hasBranchStocks && dto.stock !== undefined) {
      if (dto.stock !== existing.stock) {
        throw new BadRequestException(
          "Este producto usa inventario multisede. Modifica el stock desde el módulo de Inventario (Ajustes/Traslados) para preservar el kardex y Alegra POS.",
        );
      }
      delete updateFields.stock;
    }
    if (
      dto.alegraItemId !== undefined &&
      dto.alegraItemId !== existing.alegraItemId
    ) {
      throw new BadRequestException(
        "Usa el módulo de Inventario (Vincular con Alegra) para cambiar el ítem de Alegra asociado.",
      );
    }
    delete updateFields.alegraItemId;

    if (dto.collectionName !== undefined || dto.collection !== undefined) {
      updateFields.collectionName = dto.collectionName ?? dto.collection;
      delete updateFields.collection;
    }
    if (dto.isNewProduct !== undefined || dto.isNew !== undefined) {
      updateFields.isNewProduct = dto.isNewProduct ?? dto.isNew;
      delete updateFields.isNew;
    }
    return updateFields;
  }

  private async maybeSyncUpdatedProductToAlegra(
    slug: string,
    dto: UpdateProductDto,
  ): Promise<void> {
    if (dto.syncToAlegra === false || !this.inventorySyncService) {
      return;
    }
    const cfg = await this.inventorySyncService
      .getSyncConfig()
      .catch(() => null);
    if (cfg?.syncEnabled && cfg.autoSyncProductsToAlegra) {
      await this.inventorySyncService.syncProductToAlegra(slug).catch(() => {});
    }
  }

  async updateProduct(
    slug: string,
    dto: UpdateProductDto,
    actorId = "",
  ): Promise<ProductDocument> {
    const existing = await this.productModel.findOne({ slug }).lean();
    if (!existing) {
      throw new NotFoundException("Producto no encontrado");
    }

    const updateFields = this.buildProductUpdateFields(existing, dto);
    const updated = await this.productModel.findOneAndUpdate(
      { slug },
      { $set: updateFields },
      { returnDocument: "after" },
    );
    if (!updated) {
      throw new NotFoundException("Producto no encontrado");
    }
    this.logger.log(
      `Product updated: slug=${sanitizeForLog(slug)} actor=${sanitizeForLog(actorId || "unknown")}`,
    );

    await this.maybeSyncUpdatedProductToAlegra(slug, dto);
    await invalidateProductCacheHelper(this.kvCache, slug);
    return (await this.productModel.findOne({ slug }).lean()) ?? updated;
  }

  async deleteProduct(
    slug: string,
    actorId = "",
  ): Promise<{ message: string }> {
    const ordersWithProduct = await this.orderModel.countDocuments({
      "items.productSlug": slug,
      status: { $nin: [OrderStatus.CANCELLED, OrderStatus.DELIVERED] },
    });
    if (ordersWithProduct > 0) {
      throw new BadRequestException(
        `No se puede eliminar: hay ${ordersWithProduct} pedidos activos con el producto. Usa discontinuar.`,
      );
    }

    const result = await this.productModel.deleteOne({ slug });
    if (result.deletedCount === 0) {
      throw new NotFoundException("Producto no encontrado");
    }
    this.logger.log(
      `Product deleted: slug=${sanitizeForLog(slug)} actor=${sanitizeForLog(actorId || "unknown")}`,
    );
    await invalidateProductCacheHelper(this.kvCache, slug);
    return { message: "Producto eliminado exitosamente" };
  }

  async setProductStatus(
    slug: string,
    status: ProductStatus,
    actorId = "",
  ): Promise<ProductDocument> {
    const product = await this.productModel.findOneAndUpdate(
      { slug },
      { $set: { status } },
      { returnDocument: "after" },
    );
    if (!product) {
      throw new NotFoundException("Producto no encontrado");
    }
    this.logger.log(
      `Product status set: slug=${sanitizeForLog(slug)} status=${status} actor=${sanitizeForLog(actorId || "unknown")}`,
    );
    if (this.inventorySyncService) {
      const cfg = await this.inventorySyncService
        .getSyncConfig()
        .catch(() => null);
      if (cfg?.syncEnabled && cfg.autoSyncProductsToAlegra) {
        await this.inventorySyncService
          .syncProductToAlegra(slug)
          .catch(() => {});
      }
    }
    await invalidateProductCacheHelper(this.kvCache, slug);
    return product;
  }

  async listOrders(filters: {
    status?: string;
    limit?: number;
    page?: number;
  }) {
    const filter: Record<string, unknown> = {};
    const status = ensureString(filters.status);
    if (status) filter.status = status;

    const { limit, page, skip } = clampPagination(filters.limit, filters.page);

    const [rawItems, total] = await Promise.all([
      this.orderModel
        .find(filter)
        .select("-shippingAddress")
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      this.orderModel.countDocuments(filter),
    ]);

    const userIds = Array.from(
      new Set(
        rawItems
          .map((o) => o.userId)
          .filter(
            (id): id is string => typeof id === "string" && id.length > 0,
          ),
      ),
    );
    const users =
      userIds.length > 0
        ? await this.userModel
            .find({ _id: { $in: userIds } })
            .select("email profile.datos-personales")
            .lean()
        : [];
    const userMap = new Map(users.map((u) => [String(u._id), u]));

    const items = rawItems.map((order) => {
      const user = userMap.get(String(order.userId));
      const personal = user?.profile?.["datos-personales"];
      const fullName = [personal?.primerNombre, personal?.primerApellido]
        .filter(
          (v): v is string => typeof v === "string" && v.trim().length > 0,
        )
        .join(" ")
        .trim();

      return {
        ...order,
        totalAmount: order.total,
        userEmail: user?.email ?? undefined,
        userName: fullName || undefined,
      };
    });

    return {
      items,
      total,
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    };
  }

  async getOrder(orderNumber: string): Promise<OrderDocument> {
    const order = await this.orderModel
      .findOne({ orderNumber })
      .select("-shippingAddress")
      .lean();
    if (!order) {
      throw new NotFoundException("Pedido no encontrado");
    }
    return order;
  }

  async updateOrderStatus(
    orderNumber: string,
    dto: UpdateOrderStatusDto,
    actorId?: string,
    actorRole?: string,
  ): Promise<OrderDocument> {
    const saved = await executeUpdateOrderStatus(
      {
        orderModel: this.orderModel,
        productModel: this.productModel,
        logger: this.logger,
        kvCache: this.kvCache,
        inventorySyncService: this.inventorySyncService,
      },
      { orderNumber, dto, actorId, actorRole },
    );
    if (saved.userId) {
      void this.logisticsService
        ?.notifyManualOrderTransition({
          userId: saved.userId,
          orderNumber: saved.orderNumber,
          status: saved.status,
          trackingNumber: saved.trackingNumber ?? null,
          isPickup: saved.fulfillmentType === OrderFulfillmentType.PICKUP,
        })
        .catch(() => {});
    }
    return saved;
  }
}
