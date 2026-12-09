import { randomUUID } from "node:crypto";
import {
  BadGatewayException,
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from "@nestjs/common";
import { InjectModel } from "@nestjs/mongoose";
import { Model } from "mongoose";
import { Branch, BranchDocument, BranchStatus } from "./schemas/branch.schema";
import {
  InventoryEntityType,
  InventoryMovement,
  InventoryMovementDocument,
  InventoryMovementType,
  InventoryReferenceType,
} from "./schemas/inventory-movement.schema";
import {
  Product,
  ProductDocument,
  ProductStatus,
} from "../shop/schemas/product.schema";
import {
  Event,
  EventDocument,
  EventStatus,
} from "../events/schemas/event.schema";
import {
  Course,
  CourseDocument,
  CourseStatus,
} from "../events/schemas/course.schema";
import { AlegraService } from "../alegra/alegra.service";
import { KvCacheService } from "../kv/kv-cache.service";
import { getBogotaIsoDate } from "../alegra/alegra-inventory.helpers";
import { AdjustStockDto, TransferStockDto } from "./dto/inventory.dto";
import {
  computeOnlineSellableStock,
  computeRemainingCapacity,
  invalidateAllCourseCaches,
  invalidateAllEventCaches,
  invalidateAllShopCaches,
  normalizeBranchStockEntry,
} from "./inventory-stock.helpers";
import { parsePositiveInt } from "../common/utils/pagination.util";
import { ensureString } from "../common/utils/sanitize-query.util";
import {
  AuditSeverity,
  SecurityAuditService,
} from "../common/audit/security-audit.service";

export interface RecordMovementInput {
  entityType: InventoryEntityType;
  entitySlug: string;
  entityName: string;
  sku?: string | null;
  branchId?: string | null;
  branchCode?: string | null;
  branchName?: string | null;
  alegraItemId?: string | null;
  alegraWarehouseId?: string | null;
  movementType: InventoryMovementType;
  quantityDelta: number;
  previousStock: number;
  newStock: number;
  referenceType: InventoryReferenceType;
  referenceId: string;
  idempotencyKey?: string | null;
  alegraSynced?: boolean;
  alegraDocumentId?: string | null;
  notes?: string | null;
  actorId?: string | null;
  actorName?: string | null;
}

@Injectable()
export class InventoryOperationsService {
  private readonly logger = new Logger(InventoryOperationsService.name);

  constructor(
    @InjectModel(Branch.name)
    private readonly branchModel: Model<BranchDocument>,
    @InjectModel(InventoryMovement.name)
    private readonly movementModel: Model<InventoryMovementDocument>,
    @InjectModel(Product.name)
    private readonly productModel: Model<ProductDocument>,
    @InjectModel(Event.name)
    private readonly eventModel: Model<EventDocument>,
    @InjectModel(Course.name)
    private readonly courseModel: Model<CourseDocument>,
    private readonly alegraService: AlegraService,
    private readonly kvCache: KvCacheService,
    @Optional() private readonly securityAudit?: SecurityAuditService,
  ) {}

  private emitOperationAudit(
    eventType: string,
    actorId: string,
    path: string,
    details: Record<string, unknown>,
  ): void {
    void this.securityAudit?.recordEvent({
      requestId: randomUUID(),
      eventType,
      severity: AuditSeverity.INFO,
      clientIp: "inventory-ops",
      method: "POST",
      path,
      statusCode: 200,
      userId: actorId || null,
      details,
    });
  }

  async recordMovement(
    input: RecordMovementInput,
  ): Promise<InventoryMovementDocument | null> {
    try {
      const safeActorName = input.actorName?.includes("@")
        ? `staff:${(input.actorId ?? "").slice(-6) || "system"}`
        : (input.actorName ?? null);
      return await this.movementModel.create({
        entityType: input.entityType,
        entitySlug: input.entitySlug,
        entityName: input.entityName,
        sku: input.sku ?? null,
        branchId: input.branchId ?? null,
        branchCode: input.branchCode ?? null,
        branchName: input.branchName ?? null,
        alegraItemId: input.alegraItemId ?? null,
        alegraWarehouseId: input.alegraWarehouseId ?? null,
        movementType: input.movementType,
        quantityDelta: input.quantityDelta,
        previousStock: input.previousStock,
        newStock: input.newStock,
        referenceType: input.referenceType,
        referenceId: input.referenceId,
        idempotencyKey: input.idempotencyKey ?? null,
        alegraSynced: Boolean(input.alegraSynced),
        alegraDocumentId: input.alegraDocumentId ?? null,
        notes: input.notes ?? null,
        actorId: input.actorId ?? null,
        actorName: safeActorName,
      });
    } catch (err: unknown) {
      if (
        err &&
        typeof err === "object" &&
        "code" in err &&
        err.code === 11000
      ) {
        return null;
      }
      this.logger.error(
        `Failed to record inventory movement: ${err instanceof Error ? err.message : String(err)}`,
      );
      return null;
    }
  }

  private async getOnlineBranchIds(): Promise<Set<string>> {
    const onlineBranches = await this.branchModel
      .find({
        status: BranchStatus.ACTIVE,
        isOnlineFulfillmentEnabled: true,
      })
      .select("_id")
      .lean();
    return new Set(onlineBranches.map((b) => String(b._id)));
  }

  private async resolveTargetBranch(
    branchId?: string | null,
  ): Promise<BranchDocument | null> {
    if (branchId) {
      const found = await this.branchModel.findById(branchId).lean();
      if (!found) {
        throw new NotFoundException("Sucursal no encontrada");
      }
      if (found.status !== BranchStatus.ACTIVE) {
        throw new BadRequestException(
          "No se pueden registrar movimientos sobre una sucursal inactiva.",
        );
      }
      return found;
    }
    const def = await this.branchModel
      .findOne({ status: BranchStatus.ACTIVE, isDefault: true })
      .lean();
    if (def) return def;
    return this.branchModel
      .findOne({ status: BranchStatus.ACTIVE })
      .sort({ createdAt: 1 })
      .lean();
  }

  async adjustStock(
    dto: AdjustStockDto,
    actorId = "",
    actorName = "",
  ): Promise<{
    entityType: InventoryEntityType;
    entitySlug: string;
    previousStock: number;
    newStock: number;
    alegraSynced: boolean;
    alegraAdjustmentId: string | null;
    alegraError: string | null;
  }> {
    if (dto.entityType === InventoryEntityType.PRODUCT) {
      return this.adjustProductStock(dto, actorId, actorName);
    }
    if (dto.entityType === InventoryEntityType.EVENT) {
      return this.adjustEventCapacity(dto, actorId, actorName);
    }
    return this.adjustCourseCapacity(dto, actorId, actorName);
  }

  private async syncAdjustmentWithAlegra(params: {
    syncToAlegra?: boolean;
    alegraItemId?: string | null;
    alegraWarehouseId?: string | null;
    observations: string;
    type: "in" | "out";
    unitCost: number;
    quantity: number;
  }): Promise<{
    alegraSynced: boolean;
    alegraAdjustmentId: string | null;
    alegraError: string | null;
  }> {
    if (
      params.syncToAlegra === false ||
      !params.alegraItemId ||
      !this.alegraService.isAlegraEnabled()
    ) {
      return {
        alegraSynced: false,
        alegraAdjustmentId: null,
        alegraError: null,
      };
    }

    const adjResult = await this.alegraService.createInventoryAdjustment({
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

  private applyProductBranchDelta(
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

  private async computeNextOnlineStock(
    branchStocks: ProductDocument["branchStocks"],
    fallbackStock: number,
  ): Promise<number> {
    if (!branchStocks || branchStocks.length === 0) {
      return Math.max(0, fallbackStock);
    }
    // Fail-closed: only branches explicitly enabled for online fulfillment contribute.
    const onlineBranchIds = await this.getOnlineBranchIds();
    return computeOnlineSellableStock(branchStocks, onlineBranchIds);
  }

  private async adjustProductStock(
    dto: AdjustStockDto,
    actorId: string,
    actorName: string,
  ) {
    const product = await this.productModel.findOne({ slug: dto.entitySlug });
    if (!product) {
      throw new NotFoundException("Producto no encontrado");
    }
    const branch = await this.resolveTargetBranch(dto.branchId);
    const delta = dto.type === "in" ? dto.quantity : -dto.quantity;

    const { branchStocks, previousBranchStock, nextBranchStock } =
      this.applyProductBranchDelta(product, branch, delta, dto.quantity);

    const { alegraSynced, alegraAdjustmentId, alegraError } =
      await this.syncAdjustmentWithAlegra({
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
      this.alegraService.isAlegraEnabled() &&
      !alegraSynced
    ) {
      throw new BadGatewayException(
        `No se pudo sincronizar el ajuste con Alegra POS (${alegraError ?? "ALEGRA_ERROR"}). El stock local se mantuvo intacto para evitar desincronización.`,
      );
    }

    product.branchStocks = branchStocks;
    product.stock = await this.computeNextOnlineStock(
      branchStocks,
      nextBranchStock,
    );
    if (alegraSynced) {
      product.alegraLastSyncedAt = new Date();
      product.alegraLastSyncError = null;
    }
    await product.save();

    this.emitOperationAudit(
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

    await this.recordMovement({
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

    await invalidateAllShopCaches(this.kvCache, product.slug);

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

  private async syncCapacityAdjustmentWithAlegra(params: {
    dto: AdjustStockDto;
    alegraItemId?: string | null;
    alegraWarehouseId?: string | null;
    observations: string;
    failureContext: { subject: string; localField: string };
  }): Promise<{
    alegraSynced: boolean;
    alegraAdjustmentId: string | null;
    alegraError: string | null;
  }> {
    const shouldSync =
      params.dto.syncToAlegra !== false &&
      Boolean(params.alegraItemId) &&
      this.alegraService.isAlegraEnabled();
    if (!shouldSync || !params.alegraItemId) {
      return {
        alegraSynced: false,
        alegraAdjustmentId: null,
        alegraError: null,
      };
    }

    const adjResult = await this.alegraService.createInventoryAdjustment({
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

  private async adjustEventCapacity(
    dto: AdjustStockDto,
    actorId: string,
    actorName: string,
  ) {
    const event = await this.eventModel.findOne({ slug: dto.entitySlug });
    if (!event) {
      throw new NotFoundException("Evento no encontrado");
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
      await this.syncCapacityAdjustmentWithAlegra({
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

    this.emitOperationAudit(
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

    await this.recordMovement({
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

    await invalidateAllEventCaches(this.kvCache, event.slug);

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

  private async adjustCourseCapacity(
    dto: AdjustStockDto,
    actorId: string,
    actorName: string,
  ) {
    const course = await this.courseModel.findOne({ slug: dto.entitySlug });
    if (!course) {
      throw new NotFoundException("Curso no encontrado");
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
      await this.syncCapacityAdjustmentWithAlegra({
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

    this.emitOperationAudit(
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

    await this.recordMovement({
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

    await invalidateAllCourseCaches(this.kvCache, course.slug);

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

  private async syncTransferWithAlegra(
    dto: TransferStockDto,
    product: ProductDocument,
    originBranch: BranchDocument,
    destBranch: BranchDocument,
  ): Promise<{
    alegraSynced: boolean;
    alegraTransferId: string | null;
    alegraError: string | null;
  }> {
    if (
      dto.syncToAlegra === false ||
      !product.alegraItemId ||
      !originBranch.alegraWarehouseId ||
      !destBranch.alegraWarehouseId ||
      !this.alegraService.isAlegraEnabled()
    ) {
      return {
        alegraSynced: false,
        alegraTransferId: null,
        alegraError: null,
      };
    }

    const transferRes = await this.alegraService.createWarehouseTransfer({
      date: getBogotaIsoDate(),
      origin: { id: originBranch.alegraWarehouseId },
      destination: { id: destBranch.alegraWarehouseId },
      observations:
        dto.observations?.trim() ||
        `Traslado BSKMT ${originBranch.code} -> ${destBranch.code}`,
      items: [{ id: product.alegraItemId, quantity: dto.quantity }],
    });
    if (transferRes.transfer?.id) {
      return {
        alegraSynced: true,
        alegraTransferId: String(transferRes.transfer.id),
        alegraError: null,
      };
    }
    return {
      alegraSynced: false,
      alegraTransferId: null,
      alegraError: transferRes.error,
    };
  }

  private applyTransferBranchStocks(
    product: ProductDocument,
    originBranch: BranchDocument,
    destBranch: BranchDocument,
    quantity: number,
  ) {
    const branchStocks = Array.isArray(product.branchStocks)
      ? [...product.branchStocks]
      : [];
    const originIdStr = String(originBranch._id);
    const destIdStr = String(destBranch._id);

    const originIdx = branchStocks.findIndex((b) => b.branchId === originIdStr);
    const originEntry = originIdx >= 0 ? branchStocks[originIdx] : null;
    const originPhysical = originEntry?.stock ?? 0;
    const originReserved = originEntry?.reserved ?? 0;
    const originAvailable = Math.max(0, originPhysical - originReserved);

    if (originAvailable < quantity) {
      throw new BadRequestException(
        `Stock disponible insuficiente en ${originBranch.name}: disponible ${originAvailable}, solicitado ${quantity}.`,
      );
    }

    const nextOriginPhysical = originPhysical - quantity;
    branchStocks[originIdx] = normalizeBranchStockEntry(
      originBranch,
      nextOriginPhysical,
      originReserved,
      originEntry?.minStock ?? product.lowStockThreshold ?? 3,
    );

    const destIdx = branchStocks.findIndex((b) => b.branchId === destIdStr);
    const destEntry = destIdx >= 0 ? branchStocks[destIdx] : null;
    const destPrevPhysical = destEntry?.stock ?? 0;
    const nextDestPhysical = destPrevPhysical + quantity;
    const normalizedDest = normalizeBranchStockEntry(
      destBranch,
      nextDestPhysical,
      destEntry?.reserved ?? 0,
      destEntry?.minStock ?? product.lowStockThreshold ?? 3,
    );
    if (destIdx >= 0) {
      branchStocks[destIdx] = normalizedDest;
    } else {
      branchStocks.push(normalizedDest);
    }

    return {
      branchStocks,
      originIdStr,
      destIdStr,
      originPhysical,
      nextOriginPhysical,
      destPrevPhysical,
      nextDestPhysical,
    };
  }

  async transferStock(
    dto: TransferStockDto,
    actorId = "",
    actorName = "",
  ): Promise<{
    productSlug: string;
    originBranchName: string;
    destinationBranchName: string;
    quantity: number;
    alegraSynced: boolean;
    alegraTransferId: string | null;
    alegraError: string | null;
  }> {
    if (dto.originBranchId === dto.destinationBranchId) {
      throw new BadRequestException(
        "La sucursal de origen y destino deben ser diferentes.",
      );
    }

    const [product, originBranch, destBranch] = await Promise.all([
      this.productModel.findOne({ slug: dto.productSlug }),
      this.branchModel.findById(dto.originBranchId).lean(),
      this.branchModel.findById(dto.destinationBranchId).lean(),
    ]);

    if (!product) throw new NotFoundException("Producto no encontrado");
    if (!originBranch) {
      throw new NotFoundException("Sucursal de origen no encontrada");
    }
    if (!destBranch) {
      throw new NotFoundException("Sucursal de destino no encontrada");
    }
    if (
      originBranch.status !== BranchStatus.ACTIVE ||
      destBranch.status !== BranchStatus.ACTIVE
    ) {
      throw new BadRequestException(
        "Solo se permiten traslados entre sucursales activas.",
      );
    }

    const transferState = this.applyTransferBranchStocks(
      product,
      originBranch,
      destBranch,
      dto.quantity,
    );

    const { alegraSynced, alegraTransferId, alegraError } =
      await this.syncTransferWithAlegra(dto, product, originBranch, destBranch);

    if (
      dto.syncToAlegra !== false &&
      product.alegraItemId &&
      originBranch.alegraWarehouseId &&
      destBranch.alegraWarehouseId &&
      this.alegraService.isAlegraEnabled() &&
      !alegraSynced
    ) {
      throw new BadGatewayException(
        `No se pudo registrar el traslado en Alegra POS (${alegraError ?? "ALEGRA_ERROR"}). El inventario local se mantuvo intacto.`,
      );
    }

    product.branchStocks = transferState.branchStocks;
    product.stock = await this.computeNextOnlineStock(
      transferState.branchStocks,
      0,
    );
    if (alegraSynced) {
      product.alegraLastSyncedAt = new Date();
      product.alegraLastSyncError = null;
    }
    await product.save();

    this.emitOperationAudit(
      "INVENTORY_STOCK_TRANSFERRED",
      actorId,
      "/api/admin/inventory/transfers",
      {
        productSlug: product.slug,
        originBranchId: transferState.originIdStr,
        destinationBranchId: transferState.destIdStr,
        quantity: dto.quantity,
        alegraSynced,
      },
    );

    const refId = alegraTransferId ?? `TRF-${Date.now()}`;
    const referenceType = alegraSynced
      ? InventoryReferenceType.ALEGRA_TRANSFER
      : InventoryReferenceType.ADMIN_MANUAL;

    await Promise.all([
      this.recordMovement({
        entityType: InventoryEntityType.PRODUCT,
        entitySlug: product.slug,
        entityName: product.name,
        sku: product.sku ?? product.slug,
        branchId: transferState.originIdStr,
        branchCode: originBranch.code,
        branchName: originBranch.name,
        alegraItemId: product.alegraItemId ?? null,
        alegraWarehouseId: originBranch.alegraWarehouseId ?? null,
        movementType: InventoryMovementType.TRANSFER_OUT,
        quantityDelta: -dto.quantity,
        previousStock: transferState.originPhysical,
        newStock: transferState.nextOriginPhysical,
        referenceType,
        referenceId: refId,
        alegraSynced,
        alegraDocumentId: alegraTransferId,
        notes: dto.observations?.trim() || `Traslado hacia ${destBranch.name}`,
        actorId,
        actorName,
      }),
      this.recordMovement({
        entityType: InventoryEntityType.PRODUCT,
        entitySlug: product.slug,
        entityName: product.name,
        sku: product.sku ?? product.slug,
        branchId: transferState.destIdStr,
        branchCode: destBranch.code,
        branchName: destBranch.name,
        alegraItemId: product.alegraItemId ?? null,
        alegraWarehouseId: destBranch.alegraWarehouseId ?? null,
        movementType: InventoryMovementType.TRANSFER_IN,
        quantityDelta: dto.quantity,
        previousStock: transferState.destPrevPhysical,
        newStock: transferState.nextDestPhysical,
        referenceType,
        referenceId: refId,
        alegraSynced,
        alegraDocumentId: alegraTransferId,
        notes:
          dto.observations?.trim() || `Traslado desde ${originBranch.name}`,
        actorId,
        actorName,
      }),
    ]);

    await invalidateAllShopCaches(this.kvCache, product.slug);

    return {
      productSlug: product.slug,
      originBranchName: originBranch.name,
      destinationBranchName: destBranch.name,
      quantity: dto.quantity,
      alegraSynced,
      alegraTransferId,
      alegraError,
    };
  }

  async getOverview(branchId?: string) {
    const [branches, products, events, courses] = await Promise.all([
      this.branchModel
        .find()
        .sort({ isDefault: -1, createdAt: 1 })
        .limit(100)
        .lean(),
      this.productModel
        .find({ status: { $ne: ProductStatus.DISCONTINUED } })
        .sort({ stock: 1, name: 1 })
        .limit(500)
        .lean(),
      this.eventModel
        .find({ status: { $in: [EventStatus.PUBLISHED, EventStatus.DRAFT] } })
        .sort({ date: 1 })
        .limit(300)
        .lean(),
      this.courseModel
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
    const outOfStockProducts = productItems.filter(
      (p) => p.isOutOfStock,
    ).length;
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

  async findByBarcodeOrSku(code: string) {
    const clean = code.trim();
    if (!clean || clean.length > 64) {
      throw new BadRequestException(
        "Código de barras o SKU inválido (longitud permitida: 1 a 64 caracteres)",
      );
    }
    const product = await this.productModel
      .findOne({
        $or: [{ barcode: clean }, { sku: clean }, { slug: clean }],
      })
      .lean();
    if (!product) {
      throw new NotFoundException(
        "No se encontró ningún producto con ese código de barras o SKU",
      );
    }
    return product;
  }

  async listMovements(filters: {
    entityType?: string;
    allowedEntityTypes?: InventoryEntityType[];
    entitySlug?: string;
    branchId?: string;
    movementType?: string;
    limit?: number;
    page?: number;
  }) {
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
      this.movementModel
        .find(query)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      this.movementModel.countDocuments(query),
    ]);

    return {
      items,
      total,
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    };
  }
}
