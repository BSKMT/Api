import type { AlegraItem } from "../alegra/alegra.interfaces";
import {
  AlegraCatalogSyncStatus,
  ProductDocument,
} from "../shop/schemas/product.schema";
import { EventDocument } from "../events/schemas/event.schema";
import { CourseDocument } from "../events/schemas/course.schema";
import { BranchDocument, BranchStatus } from "./schemas/branch.schema";
import {
  InventoryEntityType,
  InventoryMovementType,
  InventoryReferenceType,
} from "./schemas/inventory-movement.schema";
import type { RecordMovementInput } from "./inventory-operations.types";
import {
  computeOnlineSellableStock,
  extractAlegraWarehouseStocks,
  normalizeBranchStockEntry,
} from "./inventory-stock.helpers";

export { aggregatePendingOnlineReservations } from "./inventory-sync-reservations.helpers";
export { logExternalPosInvoices } from "./inventory-sync-pos-invoices.helpers";

function resolveBranchPhysicalStock(
  whId: string | null | undefined,
  byWarehouse: Map<string, number>,
  totalAvailable: number,
  isDefaultBranch: boolean,
  existingStock?: number,
): number {
  if (whId && byWarehouse.has(whId)) {
    return byWarehouse.get(whId) ?? 0;
  }
  // If Alegra reports per-warehouse stock (byWarehouse.size > 0) and a linked
  // warehouse is omitted, that warehouse has 0 stock (sold out), not stale local stock.
  if (whId && byWarehouse.size > 0) {
    return 0;
  }
  if (byWarehouse.size === 0 && isDefaultBranch) {
    return totalAvailable;
  }
  return existingStock ?? 0;
}

export async function reconcileSingleProductFromAlegraItem(params: {
  product: ProductDocument;
  alegraItem: AlegraItem;
  branches: BranchDocument[];
  pendingReservations: Map<string, number>;
  recordMovement: (input: RecordMovementInput) => Promise<unknown>;
  referenceType: InventoryReferenceType;
  referenceId: string;
}): Promise<{ changed: boolean; previousStock: number; newStock: number }> {
  const {
    product,
    alegraItem,
    branches,
    pendingReservations,
    recordMovement,
    referenceType,
    referenceId,
  } = params;

  const { totalAvailable, byWarehouse } =
    extractAlegraWarehouseStocks(alegraItem);
  const previousStock = product.stock ?? 0;
  const activeBranches = branches.filter(
    (b) => b.status === BranchStatus.ACTIVE,
  );
  const onlineBranchIds = new Set(
    activeBranches
      .filter((b) => b.isOnlineFulfillmentEnabled)
      .map((b) => String(b._id)),
  );
  const defaultBranch =
    activeBranches.find((b) => b.isDefault) ?? activeBranches[0] ?? null;
  const defaultBranchId = defaultBranch ? String(defaultBranch._id) : null;

  const existingByBranch = new Map(
    (product.branchStocks ?? []).map((entry) => [entry.branchId, entry]),
  );

  const nextBranchStocks = activeBranches.map((branch) => {
    const branchIdStr = String(branch._id);
    const existing = existingByBranch.get(branchIdStr);
    const isDefaultBranch = defaultBranchId === branchIdStr;
    const physicalStock = resolveBranchPhysicalStock(
      branch.alegraWarehouseId,
      byWarehouse,
      totalAvailable,
      isDefaultBranch,
      existing?.stock,
    );
    const defaultReserved = isDefaultBranch
      ? (pendingReservations.get("__default__") ?? 0)
      : 0;
    const reservedForBranch =
      (pendingReservations.get(branchIdStr) ?? 0) + defaultReserved;

    return normalizeBranchStockEntry(
      branch,
      physicalStock,
      reservedForBranch,
      existing?.minStock ?? product.lowStockThreshold ?? 3,
    );
  });

  // Fail-closed: when active branches exist, only branches with isOnlineFulfillmentEnabled
  // contribute to online sellable stock (if all are disabled, online stock is 0).
  const nextOnlineStock =
    nextBranchStocks.length > 0
      ? computeOnlineSellableStock(nextBranchStocks, onlineBranchIds)
      : Math.max(
          0,
          totalAvailable - (pendingReservations.get("__default__") ?? 0),
        );

  const branchStocksChanged =
    nextBranchStocks.length !== (product.branchStocks ?? []).length ||
    nextBranchStocks.some((next) => {
      const prev = existingByBranch.get(next.branchId);
      return (
        prev?.stock !== next.stock ||
        prev?.reserved !== next.reserved ||
        prev?.available !== next.available
      );
    });

  const changed = previousStock !== nextOnlineStock || branchStocksChanged;

  product.alegraItemId = String(alegraItem.id);
  product.alegraSyncStatus = AlegraCatalogSyncStatus.SYNCED;
  product.alegraLastSyncedAt = new Date();
  product.alegraLastSyncError = null;
  product.branchStocks = nextBranchStocks;
  product.stock = nextOnlineStock;
  try {
    await product.save();
  } catch (err: unknown) {
    if (
      err &&
      typeof err === "object" &&
      "name" in err &&
      err.name === "VersionError"
    ) {
      // A concurrent atomic stock reservation updated this product; abort stale overwrite.
      return { changed: false, previousStock, newStock: previousStock };
    }
    throw err;
  }

  if (previousStock !== nextOnlineStock) {
    await recordMovement({
      entityType: InventoryEntityType.PRODUCT,
      entitySlug: product.slug,
      entityName: product.name,
      sku: product.sku ?? product.slug,
      alegraItemId: String(alegraItem.id),
      movementType: InventoryMovementType.ALEGRA_RECONCILE,
      quantityDelta: nextOnlineStock - previousStock,
      previousStock,
      newStock: nextOnlineStock,
      referenceType,
      referenceId,
      alegraSynced: true,
      notes: "Reconciliación automática desde stock real de Alegra",
    });
  }

  return { changed, previousStock, newStock: nextOnlineStock };
}

export async function reconcileEventOrCourseFromAlegraItem(params: {
  entityType: InventoryEntityType.EVENT | InventoryEntityType.COURSE;
  doc: EventDocument | CourseDocument;
  alegraItem: AlegraItem;
  recordMovement: (input: RecordMovementInput) => Promise<unknown>;
  referenceType: InventoryReferenceType;
  referenceId: string;
  syncedOnlineOccupied?: number;
}): Promise<{ changed: boolean; posSoldCount: number }> {
  const {
    entityType,
    doc,
    alegraItem,
    recordMovement,
    referenceType,
    referenceId,
    syncedOnlineOccupied,
  } = params;
  const { totalAvailable, byWarehouse } =
    extractAlegraWarehouseStocks(alegraItem);
  let alegraAvailable = totalAvailable;
  if (doc.alegraWarehouseId) {
    if (byWarehouse.has(doc.alegraWarehouseId)) {
      alegraAvailable = byWarehouse.get(doc.alegraWarehouseId) ?? 0;
    } else if (byWarehouse.size > 0) {
      // Warehouse linked to event/course is omitted in multi-warehouse response -> 0 available.
      alegraAvailable = 0;
    }
  }

  const onlineOccupied =
    entityType === InventoryEntityType.EVENT
      ? ((doc as EventDocument).registeredCount ?? 0)
      : ((doc as CourseDocument).enrolledCount ?? 0);
  // Only seats already deducted in Alegra (alegraStockSynced === true) reduce Alegra's balance;
  // unpaid PENDING online registrations must NOT reduce expectedAvailableWithoutPos or they erase posSoldCount.
  const deductedOnlineSeats = syncedOnlineOccupied ?? onlineOccupied;
  const maxCap = doc.maxCapacity ?? null;
  const prevPosSold = doc.posSoldCount ?? 0;

  let nextPosSold = prevPosSold;
  if (maxCap !== null && maxCap > 0) {
    const expectedAvailableWithoutPos = Math.max(
      0,
      maxCap - deductedOnlineSeats,
    );
    // If Alegra reports fewer available spots than expected, those spots were sold on POS.
    nextPosSold = Math.max(0, expectedAvailableWithoutPos - alegraAvailable);
  }

  const changed =
    nextPosSold !== prevPosSold || doc.alegraItemId !== String(alegraItem.id);
  doc.alegraItemId = String(alegraItem.id);
  doc.alegraSyncStatus = AlegraCatalogSyncStatus.SYNCED;
  doc.alegraLastSyncedAt = new Date();
  doc.alegraLastSyncError = null;
  doc.posSoldCount = nextPosSold;
  await doc.save();

  if (nextPosSold !== prevPosSold) {
    await recordMovement({
      entityType,
      entitySlug: doc.slug,
      entityName: doc.title,
      branchId: doc.branchId ?? null,
      branchName: doc.branchName ?? null,
      alegraItemId: String(alegraItem.id),
      alegraWarehouseId: doc.alegraWarehouseId ?? null,
      movementType:
        nextPosSold > prevPosSold
          ? InventoryMovementType.POS_SALE
          : InventoryMovementType.ALEGRA_RECONCILE,
      quantityDelta: -(nextPosSold - prevPosSold),
      previousStock:
        maxCap !== null
          ? Math.max(0, maxCap - onlineOccupied - prevPosSold)
          : 0,
      newStock:
        maxCap !== null
          ? Math.max(0, maxCap - onlineOccupied - nextPosSold)
          : 0,
      referenceType,
      referenceId,
      alegraSynced: true,
      notes: "Cupos reconciliados desde inventario en vivo de Alegra POS",
    });
  }

  return { changed, posSoldCount: nextPosSold };
}
