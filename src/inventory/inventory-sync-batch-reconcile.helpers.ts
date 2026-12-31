import { Logger } from "@nestjs/common";
import type { AlegraItem } from "../alegra/alegra.interfaces";
import { getBogotaIsoDate } from "../alegra/alegra-inventory.helpers";
import { AlegraService } from "../alegra/alegra.service";
import { ProductDocument } from "../shop/schemas/product.schema";
import { EventDocument } from "../events/schemas/event.schema";
import { CourseDocument } from "../events/schemas/course.schema";
import { BranchDocument } from "./schemas/branch.schema";
import {
  InventoryEntityType,
  InventoryReferenceType,
} from "./schemas/inventory-movement.schema";
import { InventoryOperationsService } from "./inventory-operations.service";
import { buildAlegraReference } from "./inventory-stock.helpers";
import {
  logExternalPosInvoices,
  reconcileEventOrCourseFromAlegraItem,
  reconcileSingleProductFromAlegraItem,
} from "./inventory-sync-reconcile.helpers";

export function buildAlegraItemIndex(alegraItems: AlegraItem[]) {
  const itemsById = new Map<string, AlegraItem>();
  const itemsByRef = new Map<string, AlegraItem>();
  for (const item of alegraItems) {
    if (!item?.id) continue;
    itemsById.set(String(item.id), item);
    if (item.reference?.trim()) {
      itemsByRef.set(item.reference.trim().toLowerCase(), item);
    }
  }
  return { itemsById, itemsByRef };
}

export async function reconcileProductsBatch(params: {
  products: ProductDocument[];
  itemsById: Map<string, AlegraItem>;
  itemsByRef: Map<string, AlegraItem>;
  branches: BranchDocument[];
  pendingAll: Map<string, Map<string, number>>;
  operationsService: InventoryOperationsService;
  refId: string;
}): Promise<number> {
  const {
    products,
    itemsById,
    itemsByRef,
    branches,
    pendingAll,
    operationsService,
    refId,
  } = params;
  const results = await Promise.all(
    products.map(async (product) => {
      const refKey = buildAlegraReference(
        "PRODUCT",
        product.slug,
        product.sku,
      ).toLowerCase();
      const matched =
        (product.alegraItemId
          ? itemsById.get(product.alegraItemId)
          : undefined) ??
        itemsByRef.get(refKey) ??
        itemsByRef.get(product.slug.toLowerCase());
      if (!matched) return 0;

      const res = await reconcileSingleProductFromAlegraItem({
        product,
        alegraItem: matched,
        branches,
        pendingReservations:
          pendingAll.get(product.slug) ?? new Map<string, number>(),
        recordMovement: (m) => operationsService.recordMovement(m),
        referenceType: InventoryReferenceType.CRON_RECONCILE,
        referenceId: refId,
      });
      return res.changed ? 1 : 0;
    }),
  );
  return results.reduce<number>((sum, n) => sum + n, 0);
}

export async function reconcileEventsBatch(params: {
  events: EventDocument[];
  itemsById: Map<string, AlegraItem>;
  itemsByRef: Map<string, AlegraItem>;
  operationsService: InventoryOperationsService;
  countSyncedEventSeats: (slug: string) => Promise<number | undefined>;
  refId: string;
}): Promise<number> {
  const {
    events,
    itemsById,
    itemsByRef,
    operationsService,
    countSyncedEventSeats,
    refId,
  } = params;
  const results = await Promise.all(
    events.map(async (event) => {
      if (event.alegraSyncEnabled === false) return 0;
      const refKey = buildAlegraReference("EVENT", event.slug).toLowerCase();
      const matched =
        (event.alegraItemId ? itemsById.get(event.alegraItemId) : undefined) ??
        itemsByRef.get(refKey);
      if (!matched) return 0;

      const syncedOnlineOccupied = await countSyncedEventSeats(event.slug);
      const res = await reconcileEventOrCourseFromAlegraItem({
        entityType: InventoryEntityType.EVENT,
        doc: event,
        alegraItem: matched,
        recordMovement: (m) => operationsService.recordMovement(m),
        referenceType: InventoryReferenceType.CRON_RECONCILE,
        referenceId: refId,
        syncedOnlineOccupied,
      });
      return res.changed ? 1 : 0;
    }),
  );
  return results.reduce<number>((sum, n) => sum + n, 0);
}

export async function reconcileCoursesBatch(params: {
  courses: CourseDocument[];
  itemsById: Map<string, AlegraItem>;
  itemsByRef: Map<string, AlegraItem>;
  operationsService: InventoryOperationsService;
  countSyncedCourseSeats: (slug: string) => Promise<number | undefined>;
  refId: string;
}): Promise<number> {
  const {
    courses,
    itemsById,
    itemsByRef,
    operationsService,
    countSyncedCourseSeats,
    refId,
  } = params;
  const results = await Promise.all(
    courses.map(async (course) => {
      if (course.alegraSyncEnabled === false) return 0;
      const refKey = buildAlegraReference("COURSE", course.slug).toLowerCase();
      const matched =
        (course.alegraItemId
          ? itemsById.get(course.alegraItemId)
          : undefined) ?? itemsByRef.get(refKey);
      if (!matched) return 0;

      const syncedOnlineOccupied = await countSyncedCourseSeats(course.slug);
      const res = await reconcileEventOrCourseFromAlegraItem({
        entityType: InventoryEntityType.COURSE,
        doc: course,
        alegraItem: matched,
        recordMovement: (m) => operationsService.recordMovement(m),
        referenceType: InventoryReferenceType.CRON_RECONCILE,
        referenceId: refId,
        syncedOnlineOccupied,
      });
      return res.changed ? 1 : 0;
    }),
  );
  return results.reduce<number>((sum, n) => sum + n, 0);
}

export async function pollExternalPosSales(params: {
  alegraService: AlegraService;
  operationsService: InventoryOperationsService;
  logger: Logger;
  branches: BranchDocument[];
  products: ProductDocument[];
  events: EventDocument[];
  courses: CourseDocument[];
}): Promise<number> {
  const {
    alegraService,
    operationsService,
    logger,
    branches,
    products,
    events,
    courses,
  } = params;
  const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const recentInvoices = await alegraService.listRecentInvoices(
    getBogotaIsoDate(yesterday),
  );
  const branchesByWhId = new Map(
    branches
      .filter((b) => b.alegraWarehouseId)
      .map((b) => [String(b.alegraWarehouseId), b]),
  );
  return logExternalPosInvoices({
    invoices: recentInvoices,
    hasKnownInvoice: (id) => alegraService.hasKnownInvoice(id),
    branchesByWhId,
    productsByAlegraId: new Map(
      products
        .filter((p) => p.alegraItemId)
        .map((p) => [String(p.alegraItemId), p]),
    ),
    eventsByAlegraId: new Map(
      events
        .filter((e) => e.alegraItemId)
        .map((e) => [String(e.alegraItemId), e]),
    ),
    coursesByAlegraId: new Map(
      courses
        .filter((c) => c.alegraItemId)
        .map((c) => [String(c.alegraItemId), c]),
    ),
    recordMovement: (m) => operationsService.recordMovement(m),
    logger,
  });
}
