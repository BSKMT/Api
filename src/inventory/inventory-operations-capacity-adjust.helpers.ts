import {
  BadGatewayException,
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from "@nestjs/common";
import { Model } from "mongoose";
import {
  InventoryEntityType,
  InventoryMovementType,
  InventoryReferenceType,
} from "./schemas/inventory-movement.schema";
import { EventDocument } from "../events/schemas/event.schema";
import { CourseDocument } from "../events/schemas/course.schema";
import { AlegraService } from "../alegra/alegra.service";
import { KvCacheService } from "../kv/kv-cache.service";
import { getBogotaIsoDate } from "../alegra/alegra-inventory.helpers";
import { AdjustStockDto } from "./dto/inventory.dto";
import {
  invalidateAllCourseCaches,
  invalidateAllEventCaches,
} from "./inventory-stock.helpers";
import type {
  EmitOperationAuditFn,
  RecordMovementFn,
  StockAdjustmentResult,
} from "./inventory-operations.types";

async function syncCapacityAdjustmentWithAlegra(
  alegraService: AlegraService,
  params: {
    dto: AdjustStockDto;
    alegraItemId?: string | null;
    alegraWarehouseId?: string | null;
    observations: string;
    failureContext: { subject: string; localField: string };
  },
): Promise<{
  alegraSynced: boolean;
  alegraAdjustmentId: string | null;
  alegraError: string | null;
}> {
  const shouldSync =
    params.dto.syncToAlegra !== false &&
    Boolean(params.alegraItemId) &&
    alegraService.isAlegraEnabled();
  if (!shouldSync || !params.alegraItemId) {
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
        type: params.dto.type,
        unitCost: 0,
        quantity: params.dto.quantity,
      },
    ],
  });
  if (!adjResult.adjustment?.id) {
    throw new BadGatewayException(
      `No se pudo sincronizar el ajuste de ${params.failureContext.subject} con Alegra POS (${adjResult.error ?? "ALEGRA_ERROR"}). El ${params.failureContext.localField} local no fue alterado.`,
    );
  }

  return {
    alegraSynced: true,
    alegraAdjustmentId: String(adjResult.adjustment.id),
    alegraError: null,
  };
}

export async function executeAdjustEventCapacity(params: {
  eventModel: Model<EventDocument>;
  alegraService: AlegraService;
  kvCache: KvCacheService;
  emitOperationAudit: EmitOperationAuditFn;
  recordMovement: RecordMovementFn;
  dto: AdjustStockDto;
  actorId: string;
  actorName: string;
}): Promise<StockAdjustmentResult> {
  const {
    eventModel,
    alegraService,
    kvCache,
    emitOperationAudit,
    recordMovement,
    dto,
    actorId,
    actorName,
  } = params;

  const event = await eventModel.findOne({ slug: dto.entitySlug });
  if (!event) {
    throw new NotFoundException("Evento no encontrado");
  }
  if (dto.branchId && event.branchId !== dto.branchId) {
    throw new ForbiddenException(
      "No puedes ajustar el aforo de un evento perteneciente a otra sucursal.",
    );
  }
  if (event.maxCapacity === null || event.maxCapacity === undefined) {
    throw new BadRequestException(
      "Este evento tiene aforo ilimitado. Define primero un aforo máximo antes de ajustar cupos.",
    );
  }
  const previousCap = event.maxCapacity;
  const delta = dto.type === "in" ? dto.quantity : -dto.quantity;
  const occupied = (event.registeredCount ?? 0) + (event.posSoldCount ?? 0);
  const nextCap = previousCap + delta;
  if (nextCap < occupied) {
    throw new BadRequestException(
      `No puedes reducir el aforo por debajo de los cupos ocupados (${occupied}).`,
    );
  }

  const { alegraSynced, alegraAdjustmentId, alegraError } =
    await syncCapacityAdjustmentWithAlegra(alegraService, {
      dto,
      alegraItemId: event.alegraItemId,
      alegraWarehouseId: event.alegraWarehouseId,
      observations: `BSKMT Evento ${event.slug}: ${dto.reason}`,
      failureContext: { subject: "aforo", localField: "aforo" },
    });

  event.maxCapacity = nextCap;
  if (alegraSynced) {
    event.alegraLastSyncedAt = new Date();
    event.alegraLastSyncError = null;
  }
  await event.save();

  emitOperationAudit(
    "INVENTORY_CAPACITY_ADJUSTED",
    actorId,
    "/api/admin/inventory/adjustments",
    {
      entityType: InventoryEntityType.EVENT,
      entitySlug: event.slug,
      delta,
      previousCap,
      nextCap,
      alegraSynced,
    },
  );

  await recordMovement({
    entityType: InventoryEntityType.EVENT,
    entitySlug: event.slug,
    entityName: event.title,
    branchId: event.branchId ?? null,
    branchName: event.branchName ?? null,
    alegraItemId: event.alegraItemId ?? null,
    alegraWarehouseId: event.alegraWarehouseId ?? null,
    movementType:
      dto.type === "in"
        ? InventoryMovementType.MANUAL_IN
        : InventoryMovementType.MANUAL_OUT,
    quantityDelta: delta,
    previousStock: previousCap,
    newStock: nextCap,
    referenceType: alegraSynced
      ? InventoryReferenceType.ALEGRA_ADJUSTMENT
      : InventoryReferenceType.ADMIN_MANUAL,
    referenceId: alegraAdjustmentId ?? `EVT-ADJ-${Date.now()}`,
    alegraSynced,
    alegraDocumentId: alegraAdjustmentId,
    notes: dto.reason,
    actorId,
    actorName,
  });

  await invalidateAllEventCaches(kvCache, event.slug);

  return {
    entityType: InventoryEntityType.EVENT,
    entitySlug: event.slug,
    previousStock: previousCap,
    newStock: nextCap,
    alegraSynced,
    alegraAdjustmentId,
    alegraError,
  };
}

export async function executeAdjustCourseCapacity(params: {
  courseModel: Model<CourseDocument>;
  alegraService: AlegraService;
  kvCache: KvCacheService;
  emitOperationAudit: EmitOperationAuditFn;
  recordMovement: RecordMovementFn;
  dto: AdjustStockDto;
  actorId: string;
  actorName: string;
}): Promise<StockAdjustmentResult> {
  const {
    courseModel,
    alegraService,
    kvCache,
    emitOperationAudit,
    recordMovement,
    dto,
    actorId,
    actorName,
  } = params;

  const course = await courseModel.findOne({ slug: dto.entitySlug });
  if (!course) {
    throw new NotFoundException("Curso no encontrado");
  }
  if (dto.branchId && course.branchId !== dto.branchId) {
    throw new ForbiddenException(
      "No puedes ajustar el cupo de un curso perteneciente a otra sucursal.",
    );
  }
  if (course.maxCapacity === null || course.maxCapacity === undefined) {
    throw new BadRequestException(
      "Este curso tiene cupo ilimitado. Define primero un cupo máximo antes de ajustar cupos.",
    );
  }
  const previousCap = course.maxCapacity;
  const delta = dto.type === "in" ? dto.quantity : -dto.quantity;
  const occupied = (course.enrolledCount ?? 0) + (course.posSoldCount ?? 0);
  const nextCap = previousCap + delta;
  if (nextCap < occupied) {
    throw new BadRequestException(
      `No puedes reducir el cupo por debajo de los inscritos actuales (${occupied}).`,
    );
  }

  const { alegraSynced, alegraAdjustmentId, alegraError } =
    await syncCapacityAdjustmentWithAlegra(alegraService, {
      dto,
      alegraItemId: course.alegraItemId,
      alegraWarehouseId: course.alegraWarehouseId,
      observations: `BSKMT Curso ${course.slug}: ${dto.reason}`,
      failureContext: { subject: "cupos", localField: "cupo" },
    });

  course.maxCapacity = nextCap;
  if (alegraSynced) {
    course.alegraLastSyncedAt = new Date();
    course.alegraLastSyncError = null;
  }
  await course.save();

  emitOperationAudit(
    "INVENTORY_CAPACITY_ADJUSTED",
    actorId,
    "/api/admin/inventory/adjustments",
    {
      entityType: InventoryEntityType.COURSE,
      entitySlug: course.slug,
      delta,
      previousCap,
      nextCap,
      alegraSynced,
    },
  );

  await recordMovement({
    entityType: InventoryEntityType.COURSE,
    entitySlug: course.slug,
    entityName: course.title,
    branchId: course.branchId ?? null,
    branchName: course.branchName ?? null,
    alegraItemId: course.alegraItemId ?? null,
    alegraWarehouseId: course.alegraWarehouseId ?? null,
    movementType:
      dto.type === "in"
        ? InventoryMovementType.MANUAL_IN
        : InventoryMovementType.MANUAL_OUT,
    quantityDelta: delta,
    previousStock: previousCap,
    newStock: nextCap,
    referenceType: alegraSynced
      ? InventoryReferenceType.ALEGRA_ADJUSTMENT
      : InventoryReferenceType.ADMIN_MANUAL,
    referenceId: alegraAdjustmentId ?? `CRS-ADJ-${Date.now()}`,
    alegraSynced,
    alegraDocumentId: alegraAdjustmentId,
    notes: dto.reason,
    actorId,
    actorName,
  });

  await invalidateAllCourseCaches(kvCache, course.slug);

  return {
    entityType: InventoryEntityType.COURSE,
    entitySlug: course.slug,
    previousStock: previousCap,
    newStock: nextCap,
    alegraSynced,
    alegraAdjustmentId,
    alegraError,
  };
}
