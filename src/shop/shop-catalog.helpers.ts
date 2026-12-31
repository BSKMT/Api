import { Model } from "mongoose";
import { KvCacheService } from "../kv/kv-cache.service";
import { ProductDocument, ProductStatus } from "./schemas/product.schema";

export const PUBLIC_PRODUCT_PROJECTION =
  "-unitCost -alegraItemId -alegraSyncStatus -alegraLastSyncedAt -alegraLastSyncError -lowStockThreshold -trackInventory -allowBackorder";

export function sanitizePublicProduct(
  product: ProductDocument,
): ProductDocument {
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

export async function queryPublicProducts(
  productModel: Model<ProductDocument>,
  kvCache: KvCacheService,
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
    const cached = await kvCache.get<ProductDocument[]>(cacheKey);
    if (cached) return cached;
  }

  const filter: Record<string, unknown> = { status: ProductStatus.PUBLISHED };
  if (featuredOnly) filter.featured = true;
  if (collection) {
    filter.$or = [{ collectionName: collection }, { collection: collection }];
  }

  const rawResult = await productModel
    .find(filter)
    .select(PUBLIC_PRODUCT_PROJECTION)
    .sort({ featured: -1, createdAt: -1 })
    .limit(limit)
    .lean();
  const result = rawResult.map((p) => sanitizePublicProduct(p));

  // M-11: Avoid KV cache key explosion by only caching valid collections with results (or unfiltered listings).
  if (!collection || (cleanCollection && result.length > 0)) {
    await kvCache.set(cacheKey, result, 300);
  }
  return result;
}

export async function queryUpcomingReleases(
  productModel: Model<ProductDocument>,
  kvCache: KvCacheService,
  limit = 10,
): Promise<ProductDocument[]> {
  const cacheKey = `shop:upcoming:${limit}`;
  const cached = await kvCache.get<ProductDocument[]>(cacheKey);
  if (cached) return cached;

  const rawResult = await productModel
    .find({
      status: ProductStatus.PUBLISHED,
      $or: [{ isNewProduct: true }, { isNew: true }],
    })
    .select(PUBLIC_PRODUCT_PROJECTION)
    .sort({ createdAt: -1 })
    .limit(limit)
    .lean();
  const result = rawResult.map((p) => sanitizePublicProduct(p));

  await kvCache.set(cacheKey, result, 300);
  return result;
}

export async function queryPublicProductBySlug(
  productModel: Model<ProductDocument>,
  kvCache: KvCacheService,
  slug: string,
): Promise<ProductDocument | null> {
  const cacheKey = `shop:product:${slug}`;
  const cached = await kvCache.get<ProductDocument>(cacheKey);
  if (cached) return cached;

  const rawResult = await productModel
    .findOne({ slug, status: ProductStatus.PUBLISHED })
    .select(PUBLIC_PRODUCT_PROJECTION)
    .lean();
  const result = rawResult ? sanitizePublicProduct(rawResult) : null;

  if (result) await kvCache.set(cacheKey, result, 300);
  return result;
}
