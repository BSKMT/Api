import { Logger } from "@nestjs/common";
import { Model } from "mongoose";
import type {
  AlegraItem,
  AlegraInvoiceResponse,
} from "../alegra/alegra.interfaces";
import {
  AlegraCatalogSyncStatus,
  ProductDocument,
} from "../shop/schemas/product.schema";
import { OrderDocument, OrderStatus } from "../shop/schemas/order.schema";
import { EventDocument } from "../events/schemas/event.schema";
import { CourseDocument } from "../events/schemas/course.schema";
import { BranchDocument, BranchStatus } from "./schemas/branch.schema";
import {
  InventoryEntityType,
  InventoryMovementType,
  InventoryReferenceType,
} from "./schemas/inventory-movement.schema";
import type { RecordMovementInput } from "./inventory-operations.service";
import {
  computeOnlineSellableStock,
  extractAlegraWarehouseStocks,
  normalizeBranchStockEntry,
} from "./inventory-stock.helpers";

function addOrderPendingReservations(
  reserved: Map<string, Map<string, number>>,
  order: { branchId?: string | null; items?: OrderDocument["items"] },
  slugFilter?: Set<string>,
): void {
  const orderBranch = order.branchId ? String(order.branchId) : "__default__";
  const items = order.items ?? [];
  for (const item of items) {
    if (slugFilter && !slugFilter.has(item.productSlug)) continue;
    const itemBranch = item.branchId ? String(item.branchId) : orderBranch;
    const slugMap = reserved.get(item.productSlug) ?? new Map<string, number>();
    slugMap.set(itemBranch, (slugMap.get(itemBranch) ?? 0) + item.quantity);
    reserved.set(item.productSlug, slugMap);
  }
}

export async function aggregatePendingOnlineReservations(
  orderModel: Model<OrderDocument>,
  productSlugs?: string | string[],
): Promise<Map<string, Map<string, number>>> {
  // Include PAID orders whose Alegra stock has not yet been deducted so reconciliation
  // never puts already-paid (but uninvoiced) units back on sale.
  const match: Record<string, unknown> = {
    status: { $in: [OrderStatus.PENDING, OrderStatus.PAID] },
    alegraStockDeducted: { $ne: true },
  };
  let slugFilter: Set<string> | undefined;
  if (typeof productSlugs === "string" && productSlugs.trim()) {
    match["items.productSlug"] = productSlugs;
    slugFilter = new Set([productSlugs]);
  } else if (Array.isArray(productSlugs) && productSlugs.length > 0) {
    const unique = Array.from(new Set(productSlugs.filter(Boolean)));
    if (unique.length > 0) {
      match["items.productSlug"] = { $in: unique };
      slugFilter = new Set(unique);
    }
  }

  const query = orderModel.find(match).select("branchId items");
  const pendingOrders = await (
    typeof query.limit === "function"
      ? query.limit(5000).lean()
      : query.lean()
  );

  // Map<productSlug, Map<branchIdOrDefault, reservedQty>>
  const reserved = new Map<string, Map<string, number>>();
  for (const order of pendingOrders) {
    addOrderPendingReservations(reserved, order, slugFilter);
  }
  return reserved;
}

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

interface PosCatalogMaps {
  branchesByWhId: Map<string, BranchDocument>;
  productsByAlegraId: Map<string, ProductDocument>;
  eventsByAlegraId: Map<string, EventDocument>;
  coursesByAlegraId: Map<string, CourseDocument>;
}

interface ResolvedPosEntity {
  entityType: InventoryEntityType;
  entitySlug: string;
  entityName: string;
  sku: string | null;
  currentStock: number;
}

function resolvePosEntityByAlegraId(
  itemId: string,
  lineReference: string | null | undefined,
  maps: PosCatalogMaps,
): ResolvedPosEntity | null {
  const product = maps.productsByAlegraId.get(itemId);
  if (product) {
    return {
      entityType: InventoryEntityType.PRODUCT,
      entitySlug: product.slug,
      entityName: product.name,
      sku: product.sku ?? lineReference ?? null,
      currentStock: product.stock,
    };
  }

  const event = maps.eventsByAlegraId.get(itemId);
  if (event) {
    const occupied = (event.registeredCount ?? 0) + (event.posSoldCount ?? 0);
    return {
      entityType: InventoryEntityType.EVENT,
      entitySlug: event.slug,
      entityName: event.title,
      sku: lineReference ?? null,
      currentStock: Math.max(0, (event.maxCapacity ?? 0) - occupied),
    };
  }

  const course = maps.coursesByAlegraId.get(itemId);
  if (course) {
    const occupied = (course.enrolledCount ?? 0) + (course.posSoldCount ?? 0);
    return {
      entityType: InventoryEntityType.COURSE,
      entitySlug: course.slug,
      entityName: course.title,
      sku: lineReference ?? null,
      currentStock: Math.max(0, (course.maxCapacity ?? 0) - occupied),
    };
  }

  return null;
}

interface PosInvoiceContext {
  invId: string;
  invNum: string;
  isVoid: boolean;
  whId: string | null;
  branchId: string | null;
  branchCode: string | null;
  branchName: string | null;
  actionLabel: "void" | "sale";
  actionNote: string;
  movementType: InventoryMovementType;
}

function buildPosMovementForLine(
  line: NonNullable<AlegraInvoiceResponse["items"]>[number],
  lineIndex: number,
  ctx: PosInvoiceContext,
  maps: PosCatalogMaps,
): { input: RecordMovementInput; logMessage: string } | null {
  const itemId = String(line.id);
  const rawQty = Number(line.quantity);
  const qty = Number.isFinite(rawQty)
    ? Math.min(1_000_000, Math.max(0, Math.floor(rawQty)))
    : 0;
  if (qty <= 0) return null;

  const entity = resolvePosEntityByAlegraId(itemId, line.reference, maps);
  if (!entity) return null;

  const quantityDelta = ctx.isVoid ? qty : -qty;
  const previousStock = ctx.isVoid
    ? Math.max(0, entity.currentStock - qty)
    : entity.currentStock + qty;

  return {
    input: {
      entityType: entity.entityType,
      entitySlug: entity.entitySlug,
      entityName: entity.entityName,
      sku: entity.sku,
      branchId: ctx.branchId,
      branchCode: ctx.branchCode,
      branchName: ctx.branchName,
      alegraItemId: itemId,
      alegraWarehouseId: ctx.whId,
      movementType: ctx.movementType,
      quantityDelta,
      previousStock,
      newStock: entity.currentStock,
      referenceType: InventoryReferenceType.ALEGRA_INVOICE,
      referenceId: ctx.invNum,
      idempotencyKey: `alegra-pos-${ctx.actionLabel}-${ctx.invId}-${itemId}-${lineIndex}`,
      alegraSynced: true,
      alegraDocumentId: ctx.invId,
      notes: `${ctx.actionNote} registrada en Alegra POS (${ctx.invNum})`,
    },
    logMessage: `Detected Alegra POS ${ctx.actionLabel}: invoice=${ctx.invNum} ${entity.entityType}=${entity.entitySlug} qty=${qty}`,
  };
}

function buildPosMovementsForInvoice(
  inv: AlegraInvoiceResponse,
  maps: PosCatalogMaps,
): Array<{
  input: RecordMovementInput;
  logMessage: string;
}> {
  const invId = String(inv.id);
  const isVoid = inv.status === "void";
  const whId = inv.warehouse?.id ? String(inv.warehouse.id) : null;
  const branch = whId ? maps.branchesByWhId.get(whId) : undefined;

  const ctx: PosInvoiceContext = {
    invId,
    invNum: inv.numberTemplate?.fullNumber ?? invId,
    isVoid,
    whId,
    branchId: branch ? String(branch._id) : null,
    branchCode: branch?.code ?? null,
    branchName: branch?.name ?? inv.warehouse?.name ?? null,
    actionLabel: isVoid ? "void" : "sale",
    actionNote: isVoid ? "Anulación" : "Venta",
    movementType: isVoid
      ? InventoryMovementType.POS_VOID
      : InventoryMovementType.POS_SALE,
  };

  return (inv.items ?? [])
    .map((line, idx) => buildPosMovementForLine(line, idx, ctx, maps))
    .filter(
      (entry): entry is { input: RecordMovementInput; logMessage: string } =>
        entry !== null,
    );
}

export async function logExternalPosInvoices(params: {
  invoices: AlegraInvoiceResponse[];
  hasKnownInvoice: (id: string) => Promise<boolean>;
  branchesByWhId: Map<string, BranchDocument>;
  productsByAlegraId: Map<string, ProductDocument>;
  eventsByAlegraId: Map<string, EventDocument>;
  coursesByAlegraId: Map<string, CourseDocument>;
  recordMovement: (input: RecordMovementInput) => Promise<unknown>;
  logger: Logger;
}): Promise<number> {
  const { invoices, hasKnownInvoice, recordMovement, logger } = params;
  const candidateInvoices = invoices.filter(
    (inv) => Boolean(inv?.id) && inv.status !== "draft",
  );

  const invoiceChecks = await Promise.all(
    candidateInvoices.map(async (inv) => ({
      inv,
      known: await hasKnownInvoice(String(inv.id)),
    })),
  );

  const maps: PosCatalogMaps = {
    branchesByWhId: params.branchesByWhId,
    productsByAlegraId: params.productsByAlegraId,
    eventsByAlegraId: params.eventsByAlegraId,
    coursesByAlegraId: params.coursesByAlegraId,
  };

  const pendingMovements = invoiceChecks
    .filter((entry) => !entry.known)
    .flatMap((entry) => buildPosMovementsForInvoice(entry.inv, maps));

  const results = await Promise.all(
    pendingMovements.map(async ({ input, logMessage }) => {
      const recorded = await recordMovement(input);
      if (recorded) {
        logger.log(logMessage);
        return 1;
      }
      return 0;
    }),
  );

  return results.reduce<number>((sum, n) => sum + n, 0);
}
