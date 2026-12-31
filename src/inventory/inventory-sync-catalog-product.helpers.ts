import { NotFoundException } from "@nestjs/common";
import { Model } from "mongoose";
import {
  AlegraCatalogSyncStatus,
  ProductDocument,
  ProductStatus,
} from "../shop/schemas/product.schema";
import { BranchDocument } from "./schemas/branch.schema";
import { AlegraService } from "../alegra/alegra.service";
import { KvCacheService } from "../kv/kv-cache.service";
import {
  buildAlegraReference,
  invalidateAllShopCaches,
} from "./inventory-stock.helpers";

export async function executeSyncProductToAlegra(params: {
  productModel: Model<ProductDocument>;
  alegraService: AlegraService;
  kvCache: KvCacheService;
  resolveDefaultWarehouseId: (
    branchId?: string | null,
  ) => Promise<{ branch: BranchDocument | null; warehouseId: string | null }>;
  slug: string;
}): Promise<{
  synced: boolean;
  alegraItemId: string | null;
  error: string | null;
}> {
  const {
    productModel,
    alegraService,
    kvCache,
    resolveDefaultWarehouseId,
    slug,
  } = params;

  if (!alegraService.isAlegraEnabled()) {
    return {
      synced: false,
      alegraItemId: null,
      error: "Alegra deshabilitado",
    };
  }
  const product = await productModel.findOne({ slug });
  if (!product) throw new NotFoundException("Producto no encontrado");

  const ref = buildAlegraReference("PRODUCT", product.slug, product.sku);
  const { warehouseId } = await resolveDefaultWarehouseId();

  let itemId = product.alegraItemId ?? null;
  if (!itemId) {
    const existing = await alegraService.findItemByReference(ref);
    if (existing?.id) {
      itemId = String(existing.id);
    }
  }

  if (itemId) {
    const updated = await alegraService.updateItem(itemId, {
      name: product.name.slice(0, 150),
      description: product.description?.slice(0, 500) || undefined,
      reference: ref,
      price: [{ idPriceList: "1", price: product.publicPrice }],
      status:
        String(product.status) === String(ProductStatus.DISCONTINUED)
          ? "inactive"
          : "active",
      inventory: {
        unit: "unit",
        unitCost: product.unitCost ?? 0,
        negativeSale: false,
      },
    });
    if (!updated.item) {
      product.alegraSyncStatus = AlegraCatalogSyncStatus.ERROR;
      product.alegraLastSyncError = updated.error;
      await product.save();
      return { synced: false, alegraItemId: itemId, error: updated.error };
    }
    product.alegraItemId = itemId;
    product.alegraSyncStatus = AlegraCatalogSyncStatus.SYNCED;
    product.alegraLastSyncedAt = new Date();
    product.alegraLastSyncError = null;
    await product.save();
    await invalidateAllShopCaches(kvCache, product.slug);
    return { synced: true, alegraItemId: itemId, error: null };
  }

  const whDistribution = (product.branchStocks ?? [])
    .filter((bs) => bs.alegraWarehouseId)
    .map((bs) => ({
      id: String(bs.alegraWarehouseId),
      initialQuantity: Math.max(0, Math.floor(bs.stock)),
      minQuantity: Math.max(0, Math.floor(bs.minStock ?? 2)),
    }));

  if (whDistribution.length === 0 && warehouseId) {
    whDistribution.push({
      id: warehouseId,
      initialQuantity: Math.max(0, Math.floor(product.stock ?? 0)),
      minQuantity: Math.max(0, Math.floor(product.lowStockThreshold ?? 3)),
    });
  }

  const created = await alegraService.createItem({
    name: product.name.slice(0, 150),
    description: product.description?.slice(0, 500) || undefined,
    reference: ref,
    price: [{ idPriceList: "1", price: product.publicPrice }],
    type: "product",
    status:
      String(product.status) === String(ProductStatus.DISCONTINUED)
        ? "inactive"
        : "active",
    inventory: {
      unit: "unit",
      unitCost: product.unitCost ?? 0,
      initialQuantity: Math.max(0, Math.floor(product.stock ?? 0)),
      negativeSale: false,
      warehouses: whDistribution.length > 0 ? whDistribution : undefined,
    },
  });

  if (!created.item?.id) {
    product.alegraSyncStatus = AlegraCatalogSyncStatus.ERROR;
    product.alegraLastSyncError = created.error;
    await product.save();
    return { synced: false, alegraItemId: null, error: created.error };
  }

  product.alegraItemId = String(created.item.id);
  product.alegraSyncStatus = AlegraCatalogSyncStatus.SYNCED;
  product.alegraLastSyncedAt = new Date();
  product.alegraLastSyncError = null;
  await product.save();
  await invalidateAllShopCaches(kvCache, product.slug);

  return { synced: true, alegraItemId: product.alegraItemId, error: null };
}
