import { BadRequestException, ConflictException } from "@nestjs/common";
import { Model } from "mongoose";
import { ProductDocument, ProductStatus } from "../shop/schemas/product.schema";
import { OrderDocument } from "../shop/schemas/order.schema";
import { BranchDocument, BranchStatus } from "./schemas/branch.schema";
import { InventoryReferenceType } from "./schemas/inventory-movement.schema";
import { InventorySyncConfigDocument } from "./schemas/inventory-sync-config.schema";
import { AlegraService } from "../alegra/alegra.service";
import { KvCacheService } from "../kv/kv-cache.service";
import { InventoryOperationsService } from "./inventory-operations.service";
import { invalidateAllShopCaches } from "./inventory-stock.helpers";
import {
  aggregatePendingOnlineReservations,
  reconcileSingleProductFromAlegraItem,
} from "./inventory-sync-reconcile.helpers";

export interface LiveCheckoutVerificationResult {
  branch: BranchDocument | null;
  alegraChecked: boolean;
}

function resolvePreferredCheckoutBranch(
  activeBranches: BranchDocument[],
  preferredBranchId: string | null | undefined,
  fulfillmentType: "SHIPPING" | "PICKUP",
): BranchDocument | null {
  if (!preferredBranchId) return null;
  const selected =
    activeBranches.find((b) => String(b._id) === preferredBranchId) ?? null;
  if (!selected) {
    throw new BadRequestException(
      "La sucursal seleccionada no está activa o no existe.",
    );
  }
  if (!selected.isOnlineFulfillmentEnabled) {
    throw new BadRequestException(
      `La sucursal ${selected.name} no está habilitada para despacho de compras en línea.`,
    );
  }
  if (fulfillmentType === "PICKUP" && !selected.allowsPickup) {
    throw new BadRequestException(
      `La sucursal ${selected.name} no tiene habilitada la recogida presencial.`,
    );
  }
  return selected;
}

async function reconcileCheckoutItemsLive(params: {
  orderModel: Model<OrderDocument>;
  alegraService: AlegraService;
  operationsService: InventoryOperationsService;
  kvCache: KvCacheService;
  items: Array<{ productSlug: string; quantity: number }>;
  bySlug: Map<string, ProductDocument>;
  activeBranches: BranchDocument[];
  config: InventorySyncConfigDocument;
}): Promise<boolean> {
  const {
    orderModel,
    alegraService,
    operationsService,
    kvCache,
    items,
    bySlug,
    activeBranches,
    config,
  } = params;

  const shouldCheckLive =
    config.syncEnabled &&
    config.strictLiveCheckOnCheckout &&
    alegraService.isAlegraEnabled() &&
    activeBranches.length > 0;
  if (!shouldCheckLive) return false;

  const targetSlugs = Array.from(new Set(items.map((i) => i.productSlug)));
  const pendingBySlug = await aggregatePendingOnlineReservations(
    orderModel,
    targetSlugs,
  );
  const seenSlugs = new Set<string>();
  const targets: Array<ProductDocument & { alegraItemId: string }> = [];
  for (const reqItem of items) {
    if (seenSlugs.has(reqItem.productSlug)) continue;
    seenSlugs.add(reqItem.productSlug);
    const product = bySlug.get(reqItem.productSlug);
    if (product?.alegraItemId) {
      targets.push(product as ProductDocument & { alegraItemId: string });
    }
  }

  const results = await Promise.all(
    targets.map(async (product) => {
      const liveRes = await alegraService.getItemById(product.alegraItemId);
      if (!liveRes.ok || !liveRes.item) {
        if (
          config.strictFailClosedOnAlegraError &&
          (product.stock ?? 0) <= config.lowStockAlertThreshold
        ) {
          throw new ConflictException(
            `No pudimos verificar en tiempo real el inventario de "${product.name}" en punto de venta. Intenta de nuevo en unos segundos.`,
          );
        }
        return false;
      }
      await reconcileSingleProductFromAlegraItem({
        product,
        alegraItem: liveRes.item,
        branches: activeBranches,
        pendingReservations:
          pendingBySlug.get(product.slug) ?? new Map<string, number>(),
        recordMovement: (m) => operationsService.recordMovement(m),
        referenceType: InventoryReferenceType.ORDER,
        referenceId: `LIVE-CHECK-${Date.now()}`,
      });
      return true;
    }),
  );

  const alegraChecked = results.some(Boolean);
  if (alegraChecked) {
    await invalidateAllShopCaches(kvCache);
  }
  return alegraChecked;
}

function branchCanFulfillItems(
  branch: BranchDocument,
  items: Array<{ productSlug: string; quantity: number }>,
  bySlug: Map<string, ProductDocument>,
): boolean {
  const bId = String(branch._id);
  return items.every((reqItem) => {
    const p = bySlug.get(reqItem.productSlug);
    if (!p) return false;
    const entry = (p.branchStocks ?? []).find((bs) => bs.branchId === bId);
    if (entry) return entry.available >= reqItem.quantity;
    return (
      (p.branchStocks ?? []).length === 0 && (p.stock ?? 0) >= reqItem.quantity
    );
  });
}

function selectDefaultCheckoutBranch(
  activeBranches: BranchDocument[],
  items: Array<{ productSlug: string; quantity: number }>,
  bySlug: Map<string, ProductDocument>,
  fulfillmentType: "SHIPPING" | "PICKUP",
): BranchDocument | null {
  if (activeBranches.length === 0) return null;
  const eligibleBranches = activeBranches.filter(
    (b) =>
      b.isOnlineFulfillmentEnabled &&
      (fulfillmentType !== "PICKUP" || b.allowsPickup),
  );
  if (eligibleBranches.length === 0) {
    throw new ConflictException(
      fulfillmentType === "PICKUP"
        ? "No hay sucursales habilitadas para recogida presencial en línea."
        : "No hay sucursales habilitadas para despacho en línea en este momento.",
    );
  }
  return (
    eligibleBranches.find((branch) =>
      branchCanFulfillItems(branch, items, bySlug),
    ) ?? eligibleBranches[0]
  );
}

function assertBranchHasStockForItems(
  selectedBranch: BranchDocument | null,
  items: Array<{ productSlug: string; quantity: number }>,
  bySlug: Map<string, ProductDocument>,
): void {
  if (!selectedBranch) return;
  const branchIdStr = String(selectedBranch._id);
  for (const reqItem of items) {
    const p = bySlug.get(reqItem.productSlug);
    if (!p) continue;
    const stocks = Array.isArray(p.branchStocks) ? p.branchStocks : [];
    if (stocks.length === 0) continue;
    const entry = stocks.find((bs) => bs.branchId === branchIdStr);
    const availableInBranch = entry ? entry.available : 0;
    if (availableInBranch < reqItem.quantity) {
      throw new ConflictException(
        `Stock insuficiente en ${selectedBranch.name} para "${p.name}" (disponible en tiempo real: ${availableInBranch}).`,
      );
    }
  }
}

export async function executeVerifyLiveAvailabilityBeforeCheckout(params: {
  branchModel: Model<BranchDocument>;
  productModel: Model<ProductDocument>;
  orderModel: Model<OrderDocument>;
  alegraService: AlegraService;
  operationsService: InventoryOperationsService;
  kvCache: KvCacheService;
  getSyncConfig: () => Promise<InventorySyncConfigDocument>;
  items: Array<{ productSlug: string; quantity: number }>;
  preferredBranchId?: string | null;
  fulfillmentType: "SHIPPING" | "PICKUP";
}): Promise<LiveCheckoutVerificationResult> {
  const {
    branchModel,
    productModel,
    orderModel,
    alegraService,
    operationsService,
    kvCache,
    getSyncConfig,
    items,
    preferredBranchId,
    fulfillmentType,
  } = params;

  const [config, activeBranches] = await Promise.all([
    getSyncConfig(),
    branchModel
      .find({ status: BranchStatus.ACTIVE })
      .sort({ isDefault: -1, createdAt: 1 })
      .lean(),
  ]);

  const preferredBranch = resolvePreferredCheckoutBranch(
    activeBranches,
    preferredBranchId,
    fulfillmentType,
  );

  const slugs = items.map((i) => i.productSlug);
  const products = await productModel.find({
    slug: { $in: slugs },
    status: ProductStatus.PUBLISHED,
  });
  const bySlug = new Map(products.map((p) => [p.slug, p]));

  const alegraChecked = await reconcileCheckoutItemsLive({
    orderModel,
    alegraService,
    operationsService,
    kvCache,
    items,
    bySlug,
    activeBranches,
    config,
  });

  const selectedBranch =
    preferredBranch ??
    selectDefaultCheckoutBranch(activeBranches, items, bySlug, fulfillmentType);

  assertBranchHasStockForItems(selectedBranch, items, bySlug);

  return { branch: selectedBranch, alegraChecked };
}
