import { NotFoundException } from "@nestjs/common";
import { Model } from "mongoose";
import {
  AlegraCatalogSyncStatus,
  ProductDocument,
} from "../shop/schemas/product.schema";
import { OrderDocument } from "../shop/schemas/order.schema";
import { EventDocument } from "../events/schemas/event.schema";
import { CourseDocument } from "../events/schemas/course.schema";
import {
  InventoryEntityType,
  InventoryMovementType,
  InventoryReferenceType,
} from "./schemas/inventory-movement.schema";
import { AlegraService } from "../alegra/alegra.service";
import { getBogotaIsoDate } from "../alegra/alegra-inventory.helpers";
import { KvCacheService } from "../kv/kv-cache.service";
import { InventoryBranchesService } from "./inventory-branches.service";
import { InventoryOperationsService } from "./inventory-operations.service";
import { LinkAlegraItemDto } from "./dto/inventory.dto";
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

export async function executeLinkAlegraItem(params: {
  productModel: Model<ProductDocument>;
  orderModel: Model<OrderDocument>;
  eventModel: Model<EventDocument>;
  courseModel: Model<CourseDocument>;
  alegraService: AlegraService;
  branchesService: InventoryBranchesService;
  operationsService: InventoryOperationsService;
  kvCache: KvCacheService;
  countSyncedEventSeats: (slug: string) => Promise<number | undefined>;
  countSyncedCourseSeats: (slug: string) => Promise<number | undefined>;
  emitSyncAudit: (
    eventType: string,
    actorId: string,
    path: string,
    details: Record<string, unknown>,
  ) => void;
  dto: LinkAlegraItemDto;
  actorId: string;
}) {
  const {
    productModel,
    orderModel,
    eventModel,
    courseModel,
    alegraService,
    branchesService,
    operationsService,
    kvCache,
    countSyncedEventSeats,
    countSyncedCourseSeats,
    emitSyncAudit,
    dto,
    actorId,
  } = params;

  const live = await alegraService.getItemById(dto.alegraItemId);
  if (!live.ok || !live.item) {
    throw new NotFoundException("No se encontró el ítem solicitado en Alegra");
  }
  const branches = await branchesService.listBranches(true);

  if (dto.entityType === InventoryEntityType.PRODUCT) {
    const product = await productModel.findOne({ slug: dto.entitySlug });
    if (!product) throw new NotFoundException("Producto no encontrado");
    if (dto.pullStockFromAlegra !== false) {
      const reservedAll = await aggregatePendingOnlineReservations(
        orderModel,
        product.slug,
      );
      await reconcileSingleProductFromAlegraItem({
        product,
        alegraItem: live.item,
        branches,
        pendingReservations:
          reservedAll.get(product.slug) ?? new Map<string, number>(),
        recordMovement: (m) => operationsService.recordMovement(m),
        referenceType: InventoryReferenceType.ADMIN_MANUAL,
        referenceId: `LINK-${dto.alegraItemId}`,
      });
    } else {
      product.alegraItemId = dto.alegraItemId;
      product.alegraSyncStatus = AlegraCatalogSyncStatus.SYNCED;
      product.alegraLastSyncedAt = new Date();
      await product.save();
    }
    emitSyncAudit(
      "INVENTORY_ALEGRA_ITEM_LINKED",
      actorId,
      "/api/admin/inventory/link",
      {
        entityType: InventoryEntityType.PRODUCT,
        entitySlug: product.slug,
        alegraItemId: dto.alegraItemId,
      },
    );
    await invalidateAllShopCaches(kvCache, product.slug);
    return {
      linked: true,
      entitySlug: product.slug,
      alegraItemId: dto.alegraItemId,
    };
  }

  if (dto.entityType === InventoryEntityType.EVENT) {
    const event = await eventModel.findOne({ slug: dto.entitySlug });
    if (!event) throw new NotFoundException("Evento no encontrado");
    const syncedOnlineOccupied = await countSyncedEventSeats(event.slug);
    await reconcileEventOrCourseFromAlegraItem({
      entityType: InventoryEntityType.EVENT,
      doc: event,
      alegraItem: live.item,
      recordMovement: (m) => operationsService.recordMovement(m),
      referenceType: InventoryReferenceType.ADMIN_MANUAL,
      referenceId: `LINK-${dto.alegraItemId}`,
      syncedOnlineOccupied,
    });
    emitSyncAudit(
      "INVENTORY_ALEGRA_ITEM_LINKED",
      actorId,
      "/api/admin/inventory/link",
      {
        entityType: InventoryEntityType.EVENT,
        entitySlug: event.slug,
        alegraItemId: dto.alegraItemId,
      },
    );
    await invalidateAllEventCaches(kvCache, event.slug);
    return {
      linked: true,
      entitySlug: event.slug,
      alegraItemId: dto.alegraItemId,
    };
  }

  const course = await courseModel.findOne({ slug: dto.entitySlug });
  if (!course) throw new NotFoundException("Curso no encontrado");
  const syncedOnlineOccupied = await countSyncedCourseSeats(course.slug);
  await reconcileEventOrCourseFromAlegraItem({
    entityType: InventoryEntityType.COURSE,
    doc: course,
    alegraItem: live.item,
    recordMovement: (m) => operationsService.recordMovement(m),
    referenceType: InventoryReferenceType.ADMIN_MANUAL,
    referenceId: `LINK-${dto.alegraItemId}`,
    syncedOnlineOccupied,
  });
  emitSyncAudit(
    "INVENTORY_ALEGRA_ITEM_LINKED",
    actorId,
    "/api/admin/inventory/link",
    {
      entityType: InventoryEntityType.COURSE,
      entitySlug: course.slug,
      alegraItemId: dto.alegraItemId,
    },
  );
  await invalidateAllCourseCaches(kvCache, course.slug);
  return {
    linked: true,
    entitySlug: course.slug,
    alegraItemId: dto.alegraItemId,
  };
}

export async function executeAdjustAlegraItemStockDelta(
  alegraService: AlegraService,
  operationsService: InventoryOperationsService,
  params: {
    entityType: InventoryEntityType;
    entitySlug: string;
    entityName: string;
    alegraItemId?: string | null;
    alegraWarehouseId?: string | null;
    unitCost?: number;
    type: "in" | "out";
    quantity: number;
    referenceType: InventoryReferenceType;
    referenceId: string;
    notes: string;
  },
): Promise<string | null> {
  if (
    !params.alegraItemId ||
    params.quantity <= 0 ||
    !alegraService.isAlegraEnabled()
  ) {
    return null;
  }

  const res = await alegraService.createInventoryAdjustment({
    date: getBogotaIsoDate(),
    warehouse: params.alegraWarehouseId
      ? { id: params.alegraWarehouseId }
      : undefined,
    observations: params.notes.slice(0, 300),
    items: [
      {
        id: params.alegraItemId,
        type: params.type,
        unitCost: params.unitCost ?? 0,
        quantity: params.quantity,
      },
    ],
  });

  const adjId = res.adjustment?.id ? String(res.adjustment.id) : null;
  await operationsService.recordMovement({
    entityType: params.entityType,
    entitySlug: params.entitySlug,
    entityName: params.entityName,
    alegraItemId: params.alegraItemId,
    alegraWarehouseId: params.alegraWarehouseId ?? null,
    movementType:
      params.type === "out"
        ? InventoryMovementType.ONLINE_SALE
        : InventoryMovementType.ONLINE_RELEASE,
    quantityDelta: params.type === "out" ? -params.quantity : params.quantity,
    previousStock: 0,
    newStock: 0,
    referenceType: params.referenceType,
    referenceId: params.referenceId,
    alegraSynced: Boolean(adjId),
    alegraDocumentId: adjId,
    notes: params.notes,
  });
  return adjId;
}
