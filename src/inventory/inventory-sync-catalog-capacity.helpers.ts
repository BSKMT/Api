import { NotFoundException } from "@nestjs/common";
import { Model } from "mongoose";
import { AlegraCatalogSyncStatus } from "../shop/schemas/product.schema";
import { EventDocument, EventStatus } from "../events/schemas/event.schema";
import { CourseDocument, CourseStatus } from "../events/schemas/course.schema";
import { BranchDocument } from "./schemas/branch.schema";
import { AlegraService } from "../alegra/alegra.service";
import { KvCacheService } from "../kv/kv-cache.service";
import {
  buildAlegraReference,
  computeRemainingCapacity,
  invalidateAllCourseCaches,
  invalidateAllEventCaches,
} from "./inventory-stock.helpers";

type ResolveWarehouseFn = (
  branchId?: string | null,
) => Promise<{ branch: BranchDocument | null; warehouseId: string | null }>;

export async function executeSyncEventToAlegra(params: {
  eventModel: Model<EventDocument>;
  alegraService: AlegraService;
  kvCache: KvCacheService;
  resolveDefaultWarehouseId: ResolveWarehouseFn;
  slug: string;
}): Promise<{
  synced: boolean;
  alegraItemId: string | null;
  error: string | null;
}> {
  const {
    eventModel,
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
  const event = await eventModel.findOne({ slug });
  if (!event) throw new NotFoundException("Evento no encontrado");

  const ref = buildAlegraReference("EVENT", event.slug);
  const { branch, warehouseId } = await resolveDefaultWarehouseId(
    event.branchId,
  );
  const remaining =
    computeRemainingCapacity(
      event.maxCapacity,
      event.registeredCount,
      event.posSoldCount,
    ) ?? 0;

  let itemId = event.alegraItemId ?? null;
  if (!itemId) {
    const existing = await alegraService.findItemByReference(ref);
    if (existing?.id) itemId = String(existing.id);
  }

  const activeStatus =
    event.status === EventStatus.PUBLISHED ? "active" : "inactive";
  const price = Math.max(0, event.nonMemberPrice ?? 0);

  if (itemId) {
    const updated = await alegraService.updateItem(itemId, {
      name: event.title.slice(0, 150),
      description: (event.description ?? event.subtitle)?.slice(0, 500),
      reference: ref,
      price: [{ idPriceList: "1", price }],
      status: activeStatus,
      inventory: { unit: "unit", unitCost: 0, negativeSale: false },
    });
    if (!updated.item) {
      event.alegraSyncStatus = AlegraCatalogSyncStatus.ERROR;
      event.alegraLastSyncError = updated.error;
      await event.save();
      return { synced: false, alegraItemId: itemId, error: updated.error };
    }
    event.alegraItemId = itemId;
    event.alegraWarehouseId = event.alegraWarehouseId ?? warehouseId;
    event.branchId = event.branchId ?? (branch ? String(branch._id) : null);
    event.branchName = event.branchName ?? branch?.name ?? null;
    event.alegraSyncStatus = AlegraCatalogSyncStatus.SYNCED;
    event.alegraLastSyncedAt = new Date();
    event.alegraLastSyncError = null;
    await event.save();
    await invalidateAllEventCaches(kvCache, event.slug);
    return { synced: true, alegraItemId: itemId, error: null };
  }

  const created = await alegraService.createItem({
    name: event.title.slice(0, 150),
    description: (event.description ?? event.subtitle)?.slice(0, 500),
    reference: ref,
    price: [{ idPriceList: "1", price }],
    type: "product",
    status: activeStatus,
    inventory: {
      unit: "unit",
      unitCost: 0,
      initialQuantity: remaining,
      negativeSale: false,
      warehouses: warehouseId
        ? [{ id: warehouseId, initialQuantity: remaining }]
        : undefined,
    },
  });

  if (!created.item?.id) {
    event.alegraSyncStatus = AlegraCatalogSyncStatus.ERROR;
    event.alegraLastSyncError = created.error;
    await event.save();
    return { synced: false, alegraItemId: null, error: created.error };
  }

  event.alegraItemId = String(created.item.id);
  event.alegraWarehouseId = warehouseId;
  event.branchId = event.branchId ?? (branch ? String(branch._id) : null);
  event.branchName = event.branchName ?? branch?.name ?? null;
  event.alegraSyncStatus = AlegraCatalogSyncStatus.SYNCED;
  event.alegraLastSyncedAt = new Date();
  event.alegraLastSyncError = null;
  await event.save();
  await invalidateAllEventCaches(kvCache, event.slug);

  return { synced: true, alegraItemId: event.alegraItemId, error: null };
}

export async function executeSyncCourseToAlegra(params: {
  courseModel: Model<CourseDocument>;
  alegraService: AlegraService;
  kvCache: KvCacheService;
  resolveDefaultWarehouseId: ResolveWarehouseFn;
  slug: string;
}): Promise<{
  synced: boolean;
  alegraItemId: string | null;
  error: string | null;
}> {
  const {
    courseModel,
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
  const course = await courseModel.findOne({ slug });
  if (!course) throw new NotFoundException("Curso no encontrado");

  const ref = buildAlegraReference("COURSE", course.slug);
  const { branch, warehouseId } = await resolveDefaultWarehouseId(
    course.branchId,
  );
  const remaining =
    computeRemainingCapacity(
      course.maxCapacity,
      course.enrolledCount,
      course.posSoldCount,
    ) ?? 0;

  let itemId = course.alegraItemId ?? null;
  if (!itemId) {
    const existing = await alegraService.findItemByReference(ref);
    if (existing?.id) itemId = String(existing.id);
  }

  const activeStatus =
    String(course.status) === String(CourseStatus.PUBLISHED)
      ? "active"
      : "inactive";
  const price = Math.max(0, course.nonMemberPrice ?? 0);

  if (itemId) {
    const updated = await alegraService.updateItem(itemId, {
      name: course.title.slice(0, 150),
      description: (course.description ?? course.subtitle)?.slice(0, 500),
      reference: ref,
      price: [{ idPriceList: "1", price }],
      status: activeStatus,
      inventory: { unit: "unit", unitCost: 0, negativeSale: false },
    });
    if (!updated.item) {
      course.alegraSyncStatus = AlegraCatalogSyncStatus.ERROR;
      course.alegraLastSyncError = updated.error;
      await course.save();
      return { synced: false, alegraItemId: itemId, error: updated.error };
    }
    course.alegraItemId = itemId;
    course.alegraWarehouseId = course.alegraWarehouseId ?? warehouseId;
    course.branchId = course.branchId ?? (branch ? String(branch._id) : null);
    course.branchName = course.branchName ?? branch?.name ?? null;
    course.alegraSyncStatus = AlegraCatalogSyncStatus.SYNCED;
    course.alegraLastSyncedAt = new Date();
    course.alegraLastSyncError = null;
    await course.save();
    await invalidateAllCourseCaches(kvCache, course.slug);
    return { synced: true, alegraItemId: itemId, error: null };
  }

  const created = await alegraService.createItem({
    name: course.title.slice(0, 150),
    description: (course.description ?? course.subtitle)?.slice(0, 500),
    reference: ref,
    price: [{ idPriceList: "1", price }],
    type: "product",
    status: activeStatus,
    inventory: {
      unit: "unit",
      unitCost: 0,
      initialQuantity: remaining,
      negativeSale: false,
      warehouses: warehouseId
        ? [{ id: warehouseId, initialQuantity: remaining }]
        : undefined,
    },
  });

  if (!created.item?.id) {
    course.alegraSyncStatus = AlegraCatalogSyncStatus.ERROR;
    course.alegraLastSyncError = created.error;
    await course.save();
    return { synced: false, alegraItemId: null, error: created.error };
  }

  course.alegraItemId = String(created.item.id);
  course.alegraWarehouseId = warehouseId;
  course.branchId = course.branchId ?? (branch ? String(branch._id) : null);
  course.branchName = course.branchName ?? branch?.name ?? null;
  course.alegraSyncStatus = AlegraCatalogSyncStatus.SYNCED;
  course.alegraLastSyncedAt = new Date();
  course.alegraLastSyncError = null;
  await course.save();
  await invalidateAllCourseCaches(kvCache, course.slug);

  return { synced: true, alegraItemId: course.alegraItemId, error: null };
}
