import { Model } from "mongoose";
import type { AlegraWebhookPayload } from "../alegra/alegra.interfaces";
import { isValidAlegraId } from "../alegra/alegra.constants";
import { AlegraService } from "../alegra/alegra.service";
import { KvCacheService } from "../kv/kv-cache.service";
import { ProductDocument } from "../shop/schemas/product.schema";
import { OrderDocument } from "../shop/schemas/order.schema";
import { EventDocument } from "../events/schemas/event.schema";
import { CourseDocument } from "../events/schemas/course.schema";
import { BranchDocument } from "./schemas/branch.schema";
import {
  InventoryEntityType,
  InventoryReferenceType,
} from "./schemas/inventory-movement.schema";
import { InventorySyncConfigDocument } from "./schemas/inventory-sync-config.schema";
import { InventoryBranchesService } from "./inventory-branches.service";
import { InventoryOperationsService } from "./inventory-operations.service";
import {
  invalidateAllCourseCaches,
  invalidateAllEventCaches,
  invalidateAllShopCaches,
} from "./inventory-stock.helpers";
import {
  aggregatePendingOnlineReservations,
  reconcileEventOrCourseFromAlegraItem,
  reconcileSingleProductFromAlegraItem,
} from "./inventory-sync-reconcile.helpers";

const MAX_WEBHOOK_ITEM_IDS = 50;

function extractAffectedWebhookItemIds(
  payload: AlegraWebhookPayload,
): Set<string> {
  const affectedItemIds = new Set<string>();
  const addIfValid = (rawId: unknown) => {
    if (affectedItemIds.size >= MAX_WEBHOOK_ITEM_IDS) return;
    if (typeof rawId !== "string" && typeof rawId !== "number") return;
    const candidate = String(rawId).trim();
    if (isValidAlegraId(candidate)) {
      affectedItemIds.add(candidate);
    }
  };
  addIfValid(payload.message?.item?.id);
  const lineGroups = [
    payload.message?.invoice?.items ?? [],
    payload.message?.inventoryAdjustment?.items ?? [],
    payload.message?.warehouseTransfer?.items ?? [],
  ];
  for (const lines of lineGroups) {
    if (!Array.isArray(lines)) continue;
    for (const line of lines) {
      addIfValid(line?.id);
      if (affectedItemIds.size >= MAX_WEBHOOK_ITEM_IDS) {
        return affectedItemIds;
      }
    }
  }
  return affectedItemIds;
}

async function reconcileWebhookItemId(params: {
  productModel: Model<ProductDocument>;
  eventModel: Model<EventDocument>;
  courseModel: Model<CourseDocument>;
  alegraService: AlegraService;
  operationsService: InventoryOperationsService;
  kvCache: KvCacheService;
  countSyncedEventSeats: (slug: string) => Promise<number | undefined>;
  countSyncedCourseSeats: (slug: string) => Promise<number | undefined>;
  itemId: string;
  branches: BranchDocument[];
  pendingAll: Map<string, Map<string, number>>;
  refId: string;
}): Promise<void> {
  const {
    productModel,
    eventModel,
    courseModel,
    alegraService,
    operationsService,
    kvCache,
    countSyncedEventSeats,
    countSyncedCourseSeats,
    itemId,
    branches,
    pendingAll,
    refId,
  } = params;

  const [product, event, course] = await Promise.all([
    productModel.findOne({ alegraItemId: itemId }),
    eventModel.findOne({ alegraItemId: itemId }),
    courseModel.findOne({ alegraItemId: itemId }),
  ]);
  if (!product && !event && !course) return;

  const liveRes = await alegraService.getItemById(itemId);
  if (!liveRes.ok || !liveRes.item) return;
  const liveItem = liveRes.item;

  const tasks: Array<Promise<unknown>> = [];
  if (product) {
    tasks.push(
      reconcileSingleProductFromAlegraItem({
        product,
        alegraItem: liveItem,
        branches,
        pendingReservations:
          pendingAll.get(product.slug) ?? new Map<string, number>(),
        recordMovement: (m) => operationsService.recordMovement(m),
        referenceType: InventoryReferenceType.ALEGRA_INVOICE,
        referenceId: refId,
      }).then(() => invalidateAllShopCaches(kvCache, product.slug)),
    );
  }
  if (event) {
    tasks.push(
      countSyncedEventSeats(event.slug)
        .then((syncedOnlineOccupied) =>
          reconcileEventOrCourseFromAlegraItem({
            entityType: InventoryEntityType.EVENT,
            doc: event,
            alegraItem: liveItem,
            recordMovement: (m) => operationsService.recordMovement(m),
            referenceType: InventoryReferenceType.ALEGRA_INVOICE,
            referenceId: refId,
            syncedOnlineOccupied,
          }),
        )
        .then(() => invalidateAllEventCaches(kvCache, event.slug)),
    );
  }
  if (course) {
    tasks.push(
      countSyncedCourseSeats(course.slug)
        .then((syncedOnlineOccupied) =>
          reconcileEventOrCourseFromAlegraItem({
            entityType: InventoryEntityType.COURSE,
            doc: course,
            alegraItem: liveItem,
            recordMovement: (m) => operationsService.recordMovement(m),
            referenceType: InventoryReferenceType.ALEGRA_INVOICE,
            referenceId: refId,
            syncedOnlineOccupied,
          }),
        )
        .then(() => invalidateAllCourseCaches(kvCache, course.slug)),
    );
  }
  await Promise.all(tasks);
}

export async function executeHandleAlegraWebhookInventoryEvent(params: {
  productModel: Model<ProductDocument>;
  orderModel: Model<OrderDocument>;
  eventModel: Model<EventDocument>;
  courseModel: Model<CourseDocument>;
  alegraService: AlegraService;
  branchesService: InventoryBranchesService;
  operationsService: InventoryOperationsService;
  kvCache: KvCacheService;
  getSyncConfig: () => Promise<InventorySyncConfigDocument>;
  reconcileAllFromAlegra: (triggerSource: string) => Promise<unknown>;
  countSyncedEventSeats: (slug: string) => Promise<number | undefined>;
  countSyncedCourseSeats: (slug: string) => Promise<number | undefined>;
  payload: AlegraWebhookPayload;
}): Promise<void> {
  const {
    productModel,
    orderModel,
    eventModel,
    courseModel,
    alegraService,
    branchesService,
    operationsService,
    kvCache,
    getSyncConfig,
    reconcileAllFromAlegra,
    countSyncedEventSeats,
    countSyncedCourseSeats,
    payload,
  } = params;

  const config = await getSyncConfig();
  if (!config.syncEnabled || !alegraService.isAlegraEnabled()) {
    return;
  }

  const affectedItemIds = extractAffectedWebhookItemIds(payload);

  if (affectedItemIds.size === 0) {
    if (payload.subject?.toLowerCase().includes("invoice")) {
      // Invoice payload without line items (e.g., POS webhook summary) -> trigger single-flight reconcile
      await reconcileAllFromAlegra("webhook-invoice");
    }
    return;
  }

  const [branches, pendingAll] = await Promise.all([
    branchesService.listBranches(true),
    aggregatePendingOnlineReservations(orderModel),
  ]);
  const refId = `WEBHOOK-${payload.subject ?? "event"}-${Date.now()}`;

  // Process webhook items sequentially to protect Alegra's 150 req/min rate limit.
  await Array.from(affectedItemIds).reduce<Promise<void>>(
    (chain, itemId) =>
      chain.then(() =>
        reconcileWebhookItemId({
          productModel,
          eventModel,
          courseModel,
          alegraService,
          operationsService,
          kvCache,
          countSyncedEventSeats,
          countSyncedCourseSeats,
          itemId,
          branches,
          pendingAll,
          refId,
        }),
      ),
    Promise.resolve(),
  );
}
