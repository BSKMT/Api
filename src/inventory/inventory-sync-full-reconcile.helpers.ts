import { Logger } from "@nestjs/common";
import { Model } from "mongoose";
import { ProductDocument, ProductStatus } from "../shop/schemas/product.schema";
import { OrderDocument } from "../shop/schemas/order.schema";
import { EventDocument, EventStatus } from "../events/schemas/event.schema";
import { CourseDocument, CourseStatus } from "../events/schemas/course.schema";
import {
  InventorySyncConfigDocument,
  SyncRunStatus,
} from "./schemas/inventory-sync-config.schema";
import { AlegraService } from "../alegra/alegra.service";
import { KvCacheService } from "../kv/kv-cache.service";
import { InventoryBranchesService } from "./inventory-branches.service";
import { InventoryOperationsService } from "./inventory-operations.service";
import {
  invalidateAllCourseCaches,
  invalidateAllEventCaches,
  invalidateAllShopCaches,
} from "./inventory-stock.helpers";
import { aggregatePendingOnlineReservations } from "./inventory-sync-reconcile.helpers";
import {
  buildAlegraItemIndex,
  pollExternalPosSales,
  reconcileCoursesBatch,
  reconcileEventsBatch,
  reconcileProductsBatch,
} from "./inventory-sync-batch-reconcile.helpers";
import { sanitizeForLog } from "../common/utils/log-redact.util";

const RECONCILE_LOCK_TTL_MS = 90_000;

export async function executeReconcileAllFromAlegra(params: {
  configModel: Model<InventorySyncConfigDocument>;
  productModel: Model<ProductDocument>;
  orderModel: Model<OrderDocument>;
  eventModel: Model<EventDocument>;
  courseModel: Model<CourseDocument>;
  alegraService: AlegraService;
  branchesService: InventoryBranchesService;
  operationsService: InventoryOperationsService;
  kvCache: KvCacheService;
  logger: Logger;
  getSyncConfig: () => Promise<InventorySyncConfigDocument>;
  countSyncedEventSeats: (slug: string) => Promise<number | undefined>;
  countSyncedCourseSeats: (slug: string) => Promise<number | undefined>;
  emitSyncAudit: (
    eventType: string,
    actorId: string,
    path: string,
    details: Record<string, unknown>,
  ) => void;
  triggerSource: string;
  actorId: string;
}) {
  const {
    configModel,
    productModel,
    orderModel,
    eventModel,
    courseModel,
    alegraService,
    branchesService,
    operationsService,
    kvCache,
    logger,
    getSyncConfig,
    countSyncedEventSeats,
    countSyncedCourseSeats,
    emitSyncAudit,
    triggerSource,
    actorId,
  } = params;

  const startedAt = Date.now();
  const config = await getSyncConfig();
  if (!config.syncEnabled || !alegraService.isAlegraEnabled()) {
    return {
      skipped: true,
      reason: !config.syncEnabled
        ? "syncEnabled=false"
        : "Alegra not configured",
    };
  }

  // Acquire atomic MongoDB single-flight lease so concurrent cron/webhook/manual runs
  // cannot stampede Alegra's 150 req/min rate limit or race product reconciliations.
  const now = new Date();
  const leaseUntil = new Date(now.getTime() + RECONCILE_LOCK_TTL_MS);
  const hasLockFn = typeof configModel.findOneAndUpdate === "function";
  if (hasLockFn) {
    const acquired = await configModel.findOneAndUpdate(
      {
        _id: config._id,
        $or: [
          { reconcileLockUntil: null },
          { reconcileLockUntil: { $exists: false } },
          { reconcileLockUntil: { $lt: now } },
        ],
      },
      { $set: { reconcileLockUntil: leaseUntil } },
      { returnDocument: "after" },
    );
    if (!acquired) {
      return {
        skipped: true,
        reason: "Reconciliation already in progress",
      };
    }
  }

  try {
    const warehouseSync = await branchesService.syncWarehousesFromAlegra();
    const [branches, alegraItems, products, events, courses, pendingAll] =
      await Promise.all([
        branchesService.listBranches(true),
        alegraService.listAllItems(),
        productModel
          .find({ status: { $ne: ProductStatus.DISCONTINUED } })
          .limit(1000),
        eventModel
          .find({
            status: { $in: [EventStatus.PUBLISHED, EventStatus.DRAFT] },
          })
          .limit(500),
        courseModel
          .find({
            status: { $in: [CourseStatus.PUBLISHED, CourseStatus.DRAFT] },
          })
          .limit(500),
        aggregatePendingOnlineReservations(orderModel),
      ]);

    const { itemsById, itemsByRef } = buildAlegraItemIndex(alegraItems);
    const refId = `SYNC-${triggerSource}-${Date.now()}`;

    const [productsUpdated, eventsUpdated, coursesUpdated] = await Promise.all([
      reconcileProductsBatch({
        products,
        itemsById,
        itemsByRef,
        branches,
        pendingAll,
        operationsService,
        refId,
      }),
      reconcileEventsBatch({
        events,
        itemsById,
        itemsByRef,
        operationsService,
        countSyncedEventSeats,
        refId,
      }),
      reconcileCoursesBatch({
        courses,
        itemsById,
        itemsByRef,
        operationsService,
        countSyncedCourseSeats,
        refId,
      }),
    ]);

    const posInvoicesDetected = config.posSalesPollingEnabled
      ? await pollExternalPosSales({
          alegraService,
          operationsService,
          logger,
          branches,
          products,
          events,
          courses,
        })
      : 0;

    if (productsUpdated > 0) await invalidateAllShopCaches(kvCache);
    if (eventsUpdated > 0) await invalidateAllEventCaches(kvCache);
    if (coursesUpdated > 0) await invalidateAllCourseCaches(kvCache);

    const summary = {
      triggerSource,
      warehousesSynced: warehouseSync.synced,
      alegraItemsScanned: alegraItems.length,
      productsUpdated,
      eventsUpdated,
      coursesUpdated,
      posInvoicesDetected,
      elapsedMs: Date.now() - startedAt,
    };

    await configModel.updateOne(
      { _id: config._id },
      {
        $set: {
          lastFullSyncAt: new Date(),
          lastPosInvoicePollAt: new Date(),
          lastFullSyncStatus: SyncRunStatus.OK,
          lastFullSyncSummary: summary,
        },
      },
    );

    if (actorId) {
      emitSyncAudit(
        "INVENTORY_FULL_SYNC_TRIGGERED",
        actorId,
        "/api/admin/inventory/sync/full",
        summary,
      );
    }

    logger.log(
      `Alegra inventory sync completed (${sanitizeForLog(triggerSource)}): products=${productsUpdated} events=${eventsUpdated} courses=${coursesUpdated} posMovements=${posInvoicesDetected} (${summary.elapsedMs}ms)`,
    );
    return summary;
  } catch (err: unknown) {
    await configModel
      .updateOne(
        { _id: config._id },
        {
          $set: {
            lastFullSyncAt: new Date(),
            lastFullSyncStatus: SyncRunStatus.ERROR,
          },
        },
      )
      .catch(() => {});
    throw err;
  } finally {
    if (hasLockFn) {
      await configModel
        .updateOne(
          { _id: config._id, reconcileLockUntil: leaseUntil },
          { $set: { reconcileLockUntil: null } },
        )
        .catch(() => {});
    }
  }
}
