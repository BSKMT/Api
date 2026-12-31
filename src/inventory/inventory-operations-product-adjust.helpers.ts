import {
  BadGatewayException,
  BadRequestException,
  NotFoundException,
} from "@nestjs/common";
import { Model } from "mongoose";
import { BranchDocument } from "./schemas/branch.schema";
import {
  InventoryEntityType,
  InventoryMovementType,
  InventoryReferenceType,
} from "./schemas/inventory-movement.schema";
import { ProductDocument } from "../shop/schemas/product.schema";
import { AlegraService } from "../alegra/alegra.service";
import { KvCacheService } from "../kv/kv-cache.service";
import { getBogotaIsoDate } from "../alegra/alegra-inventory.helpers";
import { AdjustStockDto } from "./dto/inventory.dto";
import {
  computeOnlineSellableStock,
  invalidateAllShopCaches,
  normalizeBranchStockEntry,
} from "./inventory-stock.helpers";
import type {
  EmitOperationAuditFn,
  GetOnlineBranchIdsFn,
  RecordMovementFn,
  ResolveTargetBranchFn,
  StockAdjustmentResult,
} from "./inventory-operations.types";

async function syncAdjustmentWithAlegra(
  alegraService: AlegraService,
  params: {
    syncToAlegra?: boolean;
    alegraItemId?: string | null;
    alegraWarehouseId?: string | null;
    observations: string;
    type: "in" | "out";
    unitCost: number;
    quantity: number;
  },
): Promise<{
  alegraSynced: boolean;
  alegraAdjustmentId: string | null;
  alegraError: string | null;
}> {
  if (
    params.syncToAlegra === false ||
    !params.alegraItemId ||
    !alegraService.isAlegraEnabled()
  ) {
    return {
      alegraSynced: false,
      alegraAdjustmentId: null,
      alegraError: null,
    };
  }

  const adjResult = await alegraService.createInventoryAdjustment({
    date: getBogotaIsoDate(),
    warehouse: params.alegraWarehouseId
      ? { id: params.alegraWarehouseId }
      : undefined,
    observations: params.observations,
    items: [
      {
        id: params.alegraItemId,
        type: params.type,
        unitCost: params.unitCost,
        quantity: params.quantity,
      },
    ],
  });
  if (adjResult.adjustment?.id) {
    return {
      alegraSynced: true,
      alegraAdjustmentId: String(adjResult.adjustment.id),
      alegraError: null,
    };
  }
  return {
    alegraSynced: false,
    alegraAdjustmentId: null,
    alegraError: adjResult.error,
  };
}

function applyProductBranchDelta(
  product: ProductDocument,
  branch: BranchDocument | null,
  delta: number,
  requestedQuantity: number,
) {
  const branchStocks = Array.isArray(product.branchStocks)
    ? [...product.branchStocks]
    : [];

  if (!branch) {
    const previousBranchStock = product.stock ?? 0;
    const nextBranchStock = previousBranchStock + delta;
    if (nextBranchStock < 0) {
      throw new BadRequestException(
        `Stock insuficiente: disponible ${previousBranchStock}, salida solicitada ${requestedQuantity}.`,
      );
    }
    return { branchStocks, previousBranchStock, nextBranchStock };
  }

  const branchIdStr = String(branch._id);
  const idx = branchStocks.findIndex((b) => b.branchId === branchIdStr);
  const existingEntry = idx >= 0 ? branchStocks[idx] : null;
  const fallbackStock = branchStocks.length === 0 ? (product.stock ?? 0) : 0;
  const previousBranchStock = existingEntry?.stock ?? fallbackStock;
  const reserved = existingEntry?.reserved ?? 0;
  const nextBranchStock = previousBranchStock + delta;

  if (nextBranchStock < reserved) {
    throw new BadRequestException(
      `Stock insuficiente en ${branch.name}: disponible físico ${previousBranchStock}, reservado ${reserved}.`,
    );
  }

  const nextEntry = normalizeBranchStockEntry(
    branch,
    nextBranchStock,
    reserved,
    existingEntry?.minStock ?? product.lowStockThreshold ?? 3,
  );
  if (idx >= 0) {
    branchStocks[idx] = nextEntry;
  } else {
    branchStocks.push(nextEntry);
  }

  return { branchStocks, previousBranchStock, nextBranchStock };
}

export async function computeNextOnlineStock(
  getOnlineBranchIds: GetOnlineBranchIdsFn,
  branchStocks: ProductDocument["branchStocks"],
  fallbackStock: number,
): Promise<number> {
  if (!branchStocks || branchStocks.length === 0) {
    return Math.max(0, fallbackStock);
  }
  // Fail-closed: only branches explicitly enabled for online fulfillment contribute.
  const onlineBranchIds = await getOnlineBranchIds();
  return computeOnlineSellableStock(branchStocks, onlineBranchIds);
}

export async function executeAdjustProductStock(params: {
  productModel: Model<ProductDocument>;
  alegraService: AlegraService;
  kvCache: KvCacheService;
  resolveTargetBranch: ResolveTargetBranchFn;
  getOnlineBranchIds: GetOnlineBranchIdsFn;
  emitOperationAudit: EmitOperationAuditFn;
  recordMovement: RecordMovementFn;
  dto: AdjustStockDto;
  actorId: string;
  actorName: string;
}): Promise<StockAdjustmentResult> {
  const {
    productModel,
    alegraService,
    kvCache,
    resolveTargetBranch,
    getOnlineBranchIds,
    emitOperationAudit,
    recordMovement,
    dto,
    actorId,
    actorName,
  } = params;

  const product = await productModel.findOne({ slug: dto.entitySlug });
  if (!product) {
    throw new NotFoundException("Producto no encontrado");
  }
  const branch = await resolveTargetBranch(dto.branchId);
  const delta = dto.type === "in" ? dto.quantity : -dto.quantity;

  const { branchStocks, previousBranchStock, nextBranchStock } =
    applyProductBranchDelta(product, branch, delta, dto.quantity);

  const { alegraSynced, alegraAdjustmentId, alegraError } =
    await syncAdjustmentWithAlegra(alegraService, {
      syncToAlegra: dto.syncToAlegra,
      alegraItemId: product.alegraItemId,
      alegraWarehouseId: branch?.alegraWarehouseId,
      observations: `BSKMT Ajuste (${dto.type}): ${dto.reason}`,
      type: dto.type,
      unitCost: dto.unitCost ?? product.unitCost ?? 0,
      quantity: dto.quantity,
    });

  if (
    dto.syncToAlegra !== false &&
    product.alegraItemId &&
    alegraService.isAlegraEnabled() &&
    !alegraSynced
  ) {
    throw new BadGatewayException(
      `No se pudo sincronizar el ajuste con Alegra POS (${alegraError ?? "ALEGRA_ERROR"}). El stock local se mantuvo intacto para evitar desincronización.`,
    );
  }

  product.branchStocks = branchStocks;
  product.stock = await computeNextOnlineStock(
    getOnlineBranchIds,
    branchStocks,
    nextBranchStock,
  );
  if (alegraSynced) {
    product.alegraLastSyncedAt = new Date();
    product.alegraLastSyncError = null;
  }
  await product.save();

  emitOperationAudit(
    "INVENTORY_STOCK_ADJUSTED",
    actorId,
    "/api/admin/inventory/adjustments",
    {
      entityType: InventoryEntityType.PRODUCT,
      entitySlug: product.slug,
      branchId: branch ? String(branch._id) : null,
      delta,
      previousStock: previousBranchStock,
      newStock: nextBranchStock,
      alegraSynced,
    },
  );

  await recordMovement({
    entityType: InventoryEntityType.PRODUCT,
    entitySlug: product.slug,
    entityName: product.name,
    sku: product.sku ?? product.slug,
    branchId: branch ? String(branch._id) : null,
    branchCode: branch?.code ?? null,
    branchName: branch?.name ?? null,
    alegraItemId: product.alegraItemId ?? null,
    alegraWarehouseId: branch?.alegraWarehouseId ?? null,
    movementType:
      dto.type === "in"
        ? InventoryMovementType.MANUAL_IN
        : InventoryMovementType.MANUAL_OUT,
    quantityDelta: delta,
    previousStock: previousBranchStock,
    newStock: nextBranchStock,
    referenceType: alegraSynced
      ? InventoryReferenceType.ALEGRA_ADJUSTMENT
      : InventoryReferenceType.ADMIN_MANUAL,
    referenceId: alegraAdjustmentId ?? `MANUAL-${Date.now()}`,
    alegraSynced,
    alegraDocumentId: alegraAdjustmentId,
    notes: dto.reason,
    actorId,
    actorName,
  });

  await invalidateAllShopCaches(kvCache, product.slug);

  return {
    entityType: InventoryEntityType.PRODUCT,
    entitySlug: product.slug,
    previousStock: previousBranchStock,
    newStock: nextBranchStock,
    alegraSynced,
    alegraAdjustmentId,
    alegraError,
  };
}
