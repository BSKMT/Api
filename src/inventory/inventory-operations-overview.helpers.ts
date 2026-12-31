import { BadRequestException, NotFoundException } from "@nestjs/common";
import { Model } from "mongoose";
import { BranchDocument, BranchStatus } from "./schemas/branch.schema";
import {
  InventoryEntityType,
  InventoryMovementDocument,
} from "./schemas/inventory-movement.schema";
import { ProductDocument, ProductStatus } from "../shop/schemas/product.schema";
import { EventDocument, EventStatus } from "../events/schemas/event.schema";
import { CourseDocument, CourseStatus } from "../events/schemas/course.schema";
import { computeRemainingCapacity } from "./inventory-stock.helpers";
import { parsePositiveInt } from "../common/utils/pagination.util";
import { ensureString } from "../common/utils/sanitize-query.util";

export async function executeGetInventoryOverview(
  deps: {
    branchModel: Model<BranchDocument>;
    productModel: Model<ProductDocument>;
    eventModel: Model<EventDocument>;
    courseModel: Model<CourseDocument>;
  },
  branchId?: string,
) {
  const [branches, products, events, courses] = await Promise.all([
    deps.branchModel
      .find()
      .sort({ isDefault: -1, createdAt: 1 })
      .limit(100)
      .lean(),
    deps.productModel
      .find({ status: { $ne: ProductStatus.DISCONTINUED } })
      .sort({ stock: 1, name: 1 })
      .limit(500)
      .lean(),
    deps.eventModel
      .find({ status: { $in: [EventStatus.PUBLISHED, EventStatus.DRAFT] } })
      .sort({ date: 1 })
      .limit(300)
      .lean(),
    deps.courseModel
      .find({ status: { $in: [CourseStatus.PUBLISHED, CourseStatus.DRAFT] } })
      .sort({ createdAt: -1 })
      .limit(300)
      .lean(),
  ]);

  const cleanBranchId = ensureString(branchId);

  const productItems = products.map((p) => {
    const stocks = Array.isArray(p.branchStocks) ? p.branchStocks : [];
    const scopedEntry = cleanBranchId
      ? stocks.find((s) => s.branchId === cleanBranchId)
      : null;
    const effectiveAvailable = cleanBranchId
      ? (scopedEntry?.available ?? 0)
      : p.stock;
    const visibleBranchStocks = cleanBranchId
      ? stocks.filter((s) => s.branchId === cleanBranchId)
      : stocks;
    const threshold = p.lowStockThreshold ?? 3;
    return {
      slug: p.slug,
      name: p.name,
      sku: p.sku ?? p.slug,
      barcode: p.barcode ?? null,
      collectionName: p.collectionName,
      status: p.status,
      publicPrice: p.publicPrice,
      unitCost: p.unitCost ?? 0,
      stock: cleanBranchId ? effectiveAvailable : p.stock,
      scopedAvailable: effectiveAvailable,
      lowStockThreshold: threshold,
      isLowStock: effectiveAvailable <= threshold,
      isOutOfStock: effectiveAvailable <= 0,
      alegraItemId: p.alegraItemId ?? null,
      alegraSyncStatus: p.alegraSyncStatus ?? "UNLINKED",
      alegraLastSyncedAt: p.alegraLastSyncedAt ?? null,
      alegraLastSyncError: p.alegraLastSyncError ?? null,
      branchStocks: visibleBranchStocks,
    };
  });

  const eventItems = events
    .filter((e) => !cleanBranchId || e.branchId === cleanBranchId)
    .map((e) => {
      const remaining = computeRemainingCapacity(
        e.maxCapacity,
        e.registeredCount,
        e.posSoldCount,
      );
      return {
        slug: e.slug,
        title: e.title,
        date: e.date,
        status: e.status,
        branchId: e.branchId ?? null,
        branchName: e.branchName ?? null,
        maxCapacity: e.maxCapacity ?? null,
        registeredCount: e.registeredCount ?? 0,
        posSoldCount: e.posSoldCount ?? 0,
        remainingSpots: remaining,
        nonMemberPrice: e.nonMemberPrice ?? 0,
        alegraItemId: e.alegraItemId ?? null,
        alegraWarehouseId: e.alegraWarehouseId ?? null,
        alegraSyncEnabled: e.alegraSyncEnabled !== false,
        alegraSyncStatus: e.alegraSyncStatus ?? "UNLINKED",
        alegraLastSyncedAt: e.alegraLastSyncedAt ?? null,
        alegraLastSyncError: e.alegraLastSyncError ?? null,
      };
    });

  const courseItems = courses
    .filter((c) => !cleanBranchId || c.branchId === cleanBranchId)
    .map((c) => {
      const remaining = computeRemainingCapacity(
        c.maxCapacity,
        c.enrolledCount,
        c.posSoldCount,
      );
      return {
        slug: c.slug,
        title: c.title,
        format: c.format,
        status: c.status,
        branchId: c.branchId ?? null,
        branchName: c.branchName ?? null,
        maxCapacity: c.maxCapacity ?? null,
        enrolledCount: c.enrolledCount ?? 0,
        posSoldCount: c.posSoldCount ?? 0,
        remainingSpots: remaining,
        nonMemberPrice: c.nonMemberPrice ?? 0,
        alegraItemId: c.alegraItemId ?? null,
        alegraWarehouseId: c.alegraWarehouseId ?? null,
        alegraSyncEnabled: c.alegraSyncEnabled !== false,
        alegraSyncStatus: c.alegraSyncStatus ?? "UNLINKED",
        alegraLastSyncedAt: c.alegraLastSyncedAt ?? null,
        alegraLastSyncError: c.alegraLastSyncError ?? null,
      };
    });

  const lowStockProducts = productItems.filter((p) => p.isLowStock).length;
  const outOfStockProducts = productItems.filter((p) => p.isOutOfStock).length;
  const unlinkedProducts = productItems.filter((p) => !p.alegraItemId).length;
  const unlinkedEvents = eventItems.filter(
    (e) => e.maxCapacity && e.maxCapacity > 0 && !e.alegraItemId,
  ).length;
  const unlinkedCourses = courseItems.filter(
    (c) => c.maxCapacity && c.maxCapacity > 0 && !c.alegraItemId,
  ).length;

  return {
    summary: {
      branchesCount: branches.length,
      activeBranchesCount: branches.filter(
        (b) => b.status === BranchStatus.ACTIVE,
      ).length,
      productsCount: productItems.length,
      lowStockProducts,
      outOfStockProducts,
      unlinkedProducts,
      eventsCount: eventItems.length,
      unlinkedEvents,
      coursesCount: courseItems.length,
      unlinkedCourses,
    },
    branches,
    products: productItems,
    events: eventItems,
    courses: courseItems,
  };
}

export async function executeFindByBarcodeOrSku(
  productModel: Model<ProductDocument>,
  code: string,
  scopedBranchId?: string,
) {
  const clean = code.trim();
  if (!clean || clean.length > 64) {
    throw new BadRequestException(
      "Código de barras o SKU inválido (longitud permitida: 1 a 64 caracteres)",
    );
  }
  const product = await productModel
    .findOne({
      $or: [{ barcode: clean }, { sku: clean }, { slug: clean }],
    })
    .lean();
  if (!product) {
    throw new NotFoundException(
      "No se encontró ningún producto con ese código de barras o SKU",
    );
  }
  const cleanBranchId = ensureString(scopedBranchId)?.trim();
  if (!cleanBranchId) {
    return product;
  }
  const stocks = Array.isArray(product.branchStocks)
    ? product.branchStocks
    : [];
  const visibleBranchStocks = stocks.filter(
    (s) => s.branchId === cleanBranchId,
  );
  const scopedEntry = visibleBranchStocks[0];
  return {
    ...product,
    stock: scopedEntry?.available ?? 0,
    branchStocks: visibleBranchStocks,
  };
}

export async function executeListInventoryMovements(
  movementModel: Model<InventoryMovementDocument>,
  filters: {
    entityType?: string;
    allowedEntityTypes?: InventoryEntityType[];
    entitySlug?: string;
    branchId?: string;
    movementType?: string;
    limit?: number;
    page?: number;
  },
) {
  const query: Record<string, unknown> = {};
  const entityType = ensureString(filters.entityType);
  const entitySlug = ensureString(filters.entitySlug);
  const branchId = ensureString(filters.branchId);
  const movementType = ensureString(filters.movementType);

  if (entityType) {
    query.entityType = entityType.toUpperCase();
  } else if (
    Array.isArray(filters.allowedEntityTypes) &&
    filters.allowedEntityTypes.length > 0
  ) {
    query.entityType = { $in: filters.allowedEntityTypes };
  } else if (
    Array.isArray(filters.allowedEntityTypes) &&
    filters.allowedEntityTypes.length === 0
  ) {
    return {
      items: [],
      total: 0,
      page: 1,
      limit: parsePositiveInt(filters.limit, 50, 100),
      totalPages: 1,
    };
  }
  if (entitySlug) query.entitySlug = entitySlug;
  if (branchId) query.branchId = branchId;
  if (movementType) query.movementType = movementType.toUpperCase();

  const limit = parsePositiveInt(filters.limit, 50, 100);
  const page = parsePositiveInt(filters.page, 1, 10000);
  const skip = (page - 1) * limit;

  const [items, total] = await Promise.all([
    movementModel
      .find(query)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean(),
    movementModel.countDocuments(query),
  ]);

  return {
    items,
    total,
    page,
    limit,
    totalPages: Math.max(1, Math.ceil(total / limit)),
  };
}
