import { randomUUID } from "node:crypto";
import {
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
} from "./schemas/inventory-movement.schema";
import { Product, ProductDocument } from "../shop/schemas/product.schema";
import { Event, EventDocument } from "../events/schemas/event.schema";
import { Course, CourseDocument } from "../events/schemas/course.schema";
import { AlegraService } from "../alegra/alegra.service";
import { KvCacheService } from "../kv/kv-cache.service";
import { AdjustStockDto, TransferStockDto } from "./dto/inventory.dto";
import {
  AuditSeverity,
  SecurityAuditService,
} from "../common/audit/security-audit.service";
import type {
  RecordMovementInput,
  StockAdjustmentResult,
  StockTransferResult,
} from "./inventory-operations.types";
import { executeAdjustProductStock } from "./inventory-operations-product-adjust.helpers";
import {
  executeAdjustCourseCapacity,
  executeAdjustEventCapacity,
} from "./inventory-operations-capacity-adjust.helpers";
import { executeTransferStock } from "./inventory-operations-transfer.helpers";
import {
  executeFindByBarcodeOrSku,
  executeGetInventoryOverview,
  executeListInventoryMovements,
} from "./inventory-operations-overview.helpers";

export type { RecordMovementInput } from "./inventory-operations.types";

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
  ): Promise<StockAdjustmentResult> {
    if (dto.entityType === InventoryEntityType.PRODUCT) {
      return executeAdjustProductStock({
        productModel: this.productModel,
        alegraService: this.alegraService,
        kvCache: this.kvCache,
        resolveTargetBranch: (id) => this.resolveTargetBranch(id),
        getOnlineBranchIds: () => this.getOnlineBranchIds(),
        emitOperationAudit: (eventType, actor, path, details) =>
          this.emitOperationAudit(eventType, actor, path, details),
        recordMovement: (input) => this.recordMovement(input),
        dto,
        actorId,
        actorName,
      });
    }
    if (dto.entityType === InventoryEntityType.EVENT) {
      return executeAdjustEventCapacity({
        eventModel: this.eventModel,
        alegraService: this.alegraService,
        kvCache: this.kvCache,
        emitOperationAudit: (eventType, actor, path, details) =>
          this.emitOperationAudit(eventType, actor, path, details),
        recordMovement: (input) => this.recordMovement(input),
        dto,
        actorId,
        actorName,
      });
    }
    return executeAdjustCourseCapacity({
      courseModel: this.courseModel,
      alegraService: this.alegraService,
      kvCache: this.kvCache,
      emitOperationAudit: (eventType, actor, path, details) =>
        this.emitOperationAudit(eventType, actor, path, details),
      recordMovement: (input) => this.recordMovement(input),
      dto,
      actorId,
      actorName,
    });
  }

  async transferStock(
    dto: TransferStockDto,
    actorId = "",
    actorName = "",
  ): Promise<StockTransferResult> {
    return executeTransferStock({
      branchModel: this.branchModel,
      productModel: this.productModel,
      alegraService: this.alegraService,
      kvCache: this.kvCache,
      getOnlineBranchIds: () => this.getOnlineBranchIds(),
      emitOperationAudit: (eventType, actor, path, details) =>
        this.emitOperationAudit(eventType, actor, path, details),
      recordMovement: (input) => this.recordMovement(input),
      dto,
      actorId,
      actorName,
    });
  }

  async getOverview(branchId?: string) {
    return executeGetInventoryOverview(
      {
        branchModel: this.branchModel,
        productModel: this.productModel,
        eventModel: this.eventModel,
        courseModel: this.courseModel,
      },
      branchId,
    );
  }

  async findByBarcodeOrSku(code: string, scopedBranchId?: string) {
    return executeFindByBarcodeOrSku(this.productModel, code, scopedBranchId);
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
    return executeListInventoryMovements(this.movementModel, filters);
  }
}
