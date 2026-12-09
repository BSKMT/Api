import { randomUUID } from "node:crypto";
import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
  Optional,
} from "@nestjs/common";
import { InjectModel } from "@nestjs/mongoose";
import { Model, Types } from "mongoose";
import {
  AlegraCatalogSyncStatus,
  Product,
  ProductDocument,
  ProductStatus,
} from "../shop/schemas/product.schema";
import { Order, OrderDocument } from "../shop/schemas/order.schema";
import {
  Event,
  EventDocument,
  EventStatus,
} from "../events/schemas/event.schema";
import {
  EventRegistration,
  EventRegistrationDocument,
} from "../events/schemas/event-registration.schema";
import {
  Course,
  CourseDocument,
  CourseStatus,
} from "../events/schemas/course.schema";
import {
  CourseEnrollment,
  CourseEnrollmentDocument,
} from "../events/schemas/course-enrollment.schema";
import { Branch, BranchDocument, BranchStatus } from "./schemas/branch.schema";
import {
  InventoryEntityType,
  InventoryMovementType,
  InventoryReferenceType,
} from "./schemas/inventory-movement.schema";
import {
  InventorySyncConfig,
  InventorySyncConfigDocument,
  SyncRunStatus,
} from "./schemas/inventory-sync-config.schema";
import { AlegraService } from "../alegra/alegra.service";
import type {
  AlegraItem,
  AlegraWebhookPayload,
} from "../alegra/alegra.interfaces";
import { getBogotaIsoDate } from "../alegra/alegra-inventory.helpers";
import { KvCacheService } from "../kv/kv-cache.service";
import { InventoryBranchesService } from "./inventory-branches.service";
import { InventoryOperationsService } from "./inventory-operations.service";
import {
  LinkAlegraItemDto,
  UpdateInventorySyncConfigDto,
} from "./dto/inventory.dto";
import {
  buildAlegraReference,
  computeRemainingCapacity,
  invalidateAllCourseCaches,
  invalidateAllEventCaches,
  invalidateAllShopCaches,
} from "./inventory-stock.helpers";
import {
  aggregatePendingOnlineReservations,
  logExternalPosInvoices,
  reconcileEventOrCourseFromAlegraItem,
  reconcileSingleProductFromAlegraItem,
} from "./inventory-sync-reconcile.helpers";
import { sanitizeForLog } from "../common/utils/log-redact.util";
import { isValidAlegraId } from "../alegra/alegra.constants";
import {
  AuditSeverity,
  SecurityAuditService,
} from "../common/audit/security-audit.service";

const MAX_WEBHOOK_ITEM_IDS = 50;
const RECONCILE_LOCK_TTL_MS = 90_000;

export interface LiveCheckoutVerificationResult {
  branch: BranchDocument | null;
  alegraChecked: boolean;
}

@Injectable()
export class InventorySyncService implements OnModuleInit {
  private readonly logger = new Logger(InventorySyncService.name);

  constructor(
    @InjectModel(Branch.name)
    private readonly branchModel: Model<BranchDocument>,
    @InjectModel(InventorySyncConfig.name)
    private readonly configModel: Model<InventorySyncConfigDocument>,
    @InjectModel(Product.name)
    private readonly productModel: Model<ProductDocument>,
    @InjectModel(Order.name)
    private readonly orderModel: Model<OrderDocument>,
    @InjectModel(Event.name)
    private readonly eventModel: Model<EventDocument>,
    @InjectModel(Course.name)
    private readonly courseModel: Model<CourseDocument>,
    private readonly alegraService: AlegraService,
    private readonly branchesService: InventoryBranchesService,
    private readonly operationsService: InventoryOperationsService,
    private readonly kvCache: KvCacheService,
    @Optional()
    @InjectModel(EventRegistration.name)
    private readonly eventRegistrationModel?: Model<EventRegistrationDocument>,
    @Optional()
    @InjectModel(CourseEnrollment.name)
    private readonly courseEnrollmentModel?: Model<CourseEnrollmentDocument>,
    @Optional()
    private readonly securityAudit?: SecurityAuditService,
  ) {}

  private emitSyncAudit(
    eventType: string,
    actorId: string,
    path: string,
    details: Record<string, unknown>,
  ): void {
    void this.securityAudit?.recordEvent({
      requestId: randomUUID(),
      eventType,
      severity: AuditSeverity.INFO,
      clientIp: "inventory-sync",
      method: "POST",
      path,
      statusCode: 200,
      userId: actorId || null,
      details,
    });
  }

  private async countSyncedEventSeats(
    eventSlug: string,
  ): Promise<number | undefined> {
    if (!this.eventRegistrationModel) return undefined;
    if (typeof this.eventRegistrationModel.aggregate === "function") {
      const agg = await this.eventRegistrationModel.aggregate<{
        total: number;
      }>([
        {
          $match: {
            eventSlug,
            status: { $ne: "CANCELLED" },
            alegraStockSynced: true,
          },
        },
        {
          $group: {
            _id: null,
            total: { $sum: { $max: [1, { $ifNull: ["$seatCount", 1] }] } },
          },
        },
      ]);
      return agg[0]?.total ?? 0;
    }
    const rows = await this.eventRegistrationModel
      .find({
        eventSlug,
        status: { $ne: "CANCELLED" },
        alegraStockSynced: true,
      })
      .select("seatCount")
      .limit(5000)
      .lean();
    return rows.reduce((sum, r) => sum + Math.max(1, r.seatCount ?? 1), 0);
  }

  private async countSyncedCourseSeats(
    courseSlug: string,
  ): Promise<number | undefined> {
    if (!this.courseEnrollmentModel) return undefined;
    return this.courseEnrollmentModel.countDocuments({
      courseSlug,
      status: { $ne: "CANCELLED" },
      alegraStockSynced: true,
    });
  }

  onModuleInit(): void {
    this.alegraService.registerInventoryWebhookHandler((payload) =>
      this.handleAlegraWebhookInventoryEvent(payload),
    );
  }

  async getSyncConfig(): Promise<InventorySyncConfigDocument> {
    if (typeof this.configModel.findOneAndUpdate === "function") {
      const cfg = await this.configModel.findOneAndUpdate(
        { key: "global" },
        { $setOnInsert: { key: "global" } },
        { upsert: true, returnDocument: "after" },
      );
      if (cfg) return cfg;
    }
    let cfg = await this.configModel.findOne({ key: "global" });
    cfg ??= await this.configModel.create({ key: "global" });
    return cfg;
  }

  async updateSyncConfig(
    dto: UpdateInventorySyncConfigDto,
    actorId = "",
  ): Promise<InventorySyncConfigDocument> {
    if (dto.defaultOnlineBranchId) {
      if (!Types.ObjectId.isValid(dto.defaultOnlineBranchId)) {
        throw new BadRequestException("ID de sucursal predeterminada inválido");
      }
      const branch = await this.branchModel
        .findOne({
          _id: dto.defaultOnlineBranchId,
          status: BranchStatus.ACTIVE,
        })
        .select("_id")
        .lean();
      if (!branch) {
        throw new BadRequestException(
          "La sucursal predeterminada seleccionada no existe o está inactiva.",
        );
      }
    }
    const cfg = await this.getSyncConfig();
    const patch: Record<string, unknown> = {
      ...dto,
      updatedBy: actorId || null,
    };
    const updated = await this.configModel.findOneAndUpdate(
      { _id: cfg._id },
      { $set: patch },
      { returnDocument: "after" },
    );
    this.logger.log(
      `InventorySyncConfig updated by actor=${sanitizeForLog(actorId || "system")} syncEnabled=${String(updated?.syncEnabled ?? cfg.syncEnabled)} strictLiveCheck=${String(updated?.strictLiveCheckOnCheckout ?? cfg.strictLiveCheckOnCheckout)}`,
    );
    this.emitSyncAudit(
      "INVENTORY_SYNC_CONFIG_UPDATED",
      actorId,
      "/api/admin/inventory/config",
      {
        changedFields: Object.keys(dto),
        syncEnabled: updated?.syncEnabled ?? cfg.syncEnabled,
        strictLiveCheckOnCheckout:
          updated?.strictLiveCheckOnCheckout ?? cfg.strictLiveCheckOnCheckout,
        strictFailClosedOnAlegraError:
          updated?.strictFailClosedOnAlegraError ??
          cfg.strictFailClosedOnAlegraError,
      },
    );
    return updated ?? cfg;
  }

  async getAlegraDiagnostics() {
    const [config, branches, warehouses, webhookCheck] = await Promise.all([
      this.getSyncConfig(),
      this.branchesService.listBranches(true),
      this.alegraService.listWarehouses(),
      this.alegraService.checkWebhooksSupport(),
    ]);

    if (config.webhooksEnabled !== webhookCheck.supported) {
      await this.configModel
        .updateOne(
          { _id: config._id },
          { $set: { webhooksEnabled: webhookCheck.supported } },
        )
        .catch(() => {});
    }

    return {
      alegraConfigured: this.alegraService.isAlegraEnabled(),
      webhooksSupportedByPlan: webhookCheck.supported,
      webhooksHttpStatus: webhookCheck.status,
      config,
      branchesCount: branches.length,
      alegraWarehousesCount: warehouses.length,
      alegraWarehouses: warehouses,
    };
  }

  private async resolveDefaultWarehouseId(
    branchId?: string | null,
  ): Promise<{ branch: BranchDocument | null; warehouseId: string | null }> {
    if (branchId && Types.ObjectId.isValid(branchId)) {
      const b = await this.branchModel.findById(branchId).lean();
      if (b) return { branch: b, warehouseId: b.alegraWarehouseId ?? null };
    }
    const defaultBranch = await this.branchesService.getDefaultBranch();
    if (defaultBranch?.alegraWarehouseId) {
      return {
        branch: defaultBranch,
        warehouseId: defaultBranch.alegraWarehouseId,
      };
    }
    const cfg = await this.getSyncConfig();
    if (cfg.defaultAlegraWarehouseId) {
      return {
        branch: defaultBranch,
        warehouseId: cfg.defaultAlegraWarehouseId,
      };
    }
    const whs = await this.alegraService.listWarehouses();
    const defWh = whs.find((w) => w.isDefault) ?? whs[0];
    return {
      branch: defaultBranch,
      warehouseId: defWh?.id ? String(defWh.id) : null,
    };
  }

  async syncProductToAlegra(slug: string): Promise<{
    synced: boolean;
    alegraItemId: string | null;
    error: string | null;
  }> {
    if (!this.alegraService.isAlegraEnabled()) {
      return {
        synced: false,
        alegraItemId: null,
        error: "Alegra deshabilitado",
      };
    }
    const product = await this.productModel.findOne({ slug });
    if (!product) throw new NotFoundException("Producto no encontrado");

    const ref = buildAlegraReference("PRODUCT", product.slug, product.sku);
    const { warehouseId } = await this.resolveDefaultWarehouseId();

    let itemId = product.alegraItemId ?? null;
    if (!itemId) {
      const existing = await this.alegraService.findItemByReference(ref);
      if (existing?.id) {
        itemId = String(existing.id);
      }
    }

    if (itemId) {
      const updated = await this.alegraService.updateItem(itemId, {
        name: product.name.slice(0, 150),
        description: product.description?.slice(0, 500) || undefined,
        reference: ref,
        price: [{ idPriceList: "1", price: product.publicPrice }],
        status:
          String(product.status) === String(ProductStatus.DISCONTINUED)
            ? "inactive"
            : "active",
        inventory: {
          unit: "unit",
          unitCost: product.unitCost ?? 0,
          negativeSale: false,
        },
      });
      if (!updated.item) {
        product.alegraSyncStatus = AlegraCatalogSyncStatus.ERROR;
        product.alegraLastSyncError = updated.error;
        await product.save();
        return { synced: false, alegraItemId: itemId, error: updated.error };
      }
      product.alegraItemId = itemId;
      product.alegraSyncStatus = AlegraCatalogSyncStatus.SYNCED;
      product.alegraLastSyncedAt = new Date();
      product.alegraLastSyncError = null;
      await product.save();
      await invalidateAllShopCaches(this.kvCache, product.slug);
      return { synced: true, alegraItemId: itemId, error: null };
    }

    const whDistribution = (product.branchStocks ?? [])
      .filter((bs) => bs.alegraWarehouseId)
      .map((bs) => ({
        id: String(bs.alegraWarehouseId),
        initialQuantity: Math.max(0, Math.floor(bs.stock)),
        minQuantity: Math.max(0, Math.floor(bs.minStock ?? 2)),
      }));

    if (whDistribution.length === 0 && warehouseId) {
      whDistribution.push({
        id: warehouseId,
        initialQuantity: Math.max(0, Math.floor(product.stock ?? 0)),
        minQuantity: Math.max(0, Math.floor(product.lowStockThreshold ?? 3)),
      });
    }

    const created = await this.alegraService.createItem({
      name: product.name.slice(0, 150),
      description: product.description?.slice(0, 500) || undefined,
      reference: ref,
      price: [{ idPriceList: "1", price: product.publicPrice }],
      type: "product",
      status:
        String(product.status) === String(ProductStatus.DISCONTINUED)
          ? "inactive"
          : "active",
      inventory: {
        unit: "unit",
        unitCost: product.unitCost ?? 0,
        initialQuantity: Math.max(0, Math.floor(product.stock ?? 0)),
        negativeSale: false,
        warehouses: whDistribution.length > 0 ? whDistribution : undefined,
      },
    });

    if (!created.item?.id) {
      product.alegraSyncStatus = AlegraCatalogSyncStatus.ERROR;
      product.alegraLastSyncError = created.error;
      await product.save();
      return { synced: false, alegraItemId: null, error: created.error };
    }

    product.alegraItemId = String(created.item.id);
    product.alegraSyncStatus = AlegraCatalogSyncStatus.SYNCED;
    product.alegraLastSyncedAt = new Date();
    product.alegraLastSyncError = null;
    await product.save();
    await invalidateAllShopCaches(this.kvCache, product.slug);

    return { synced: true, alegraItemId: product.alegraItemId, error: null };
  }

  async syncEventToAlegra(slug: string): Promise<{
    synced: boolean;
    alegraItemId: string | null;
    error: string | null;
  }> {
    if (!this.alegraService.isAlegraEnabled()) {
      return {
        synced: false,
        alegraItemId: null,
        error: "Alegra deshabilitado",
      };
    }
    const event = await this.eventModel.findOne({ slug });
    if (!event) throw new NotFoundException("Evento no encontrado");

    const ref = buildAlegraReference("EVENT", event.slug);
    const { branch, warehouseId } = await this.resolveDefaultWarehouseId(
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
      const existing = await this.alegraService.findItemByReference(ref);
      if (existing?.id) itemId = String(existing.id);
    }

    const activeStatus =
      event.status === EventStatus.PUBLISHED ? "active" : "inactive";
    const price = Math.max(0, event.nonMemberPrice ?? 0);

    if (itemId) {
      const updated = await this.alegraService.updateItem(itemId, {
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
      await invalidateAllEventCaches(this.kvCache, event.slug);
      return { synced: true, alegraItemId: itemId, error: null };
    }

    const created = await this.alegraService.createItem({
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
    await invalidateAllEventCaches(this.kvCache, event.slug);

    return { synced: true, alegraItemId: event.alegraItemId, error: null };
  }

  async syncCourseToAlegra(slug: string): Promise<{
    synced: boolean;
    alegraItemId: string | null;
    error: string | null;
  }> {
    if (!this.alegraService.isAlegraEnabled()) {
      return {
        synced: false,
        alegraItemId: null,
        error: "Alegra deshabilitado",
      };
    }
    const course = await this.courseModel.findOne({ slug });
    if (!course) throw new NotFoundException("Curso no encontrado");

    const ref = buildAlegraReference("COURSE", course.slug);
    const { branch, warehouseId } = await this.resolveDefaultWarehouseId(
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
      const existing = await this.alegraService.findItemByReference(ref);
      if (existing?.id) itemId = String(existing.id);
    }

    const activeStatus =
      String(course.status) === String(CourseStatus.PUBLISHED)
        ? "active"
        : "inactive";
    const price = Math.max(0, course.nonMemberPrice ?? 0);

    if (itemId) {
      const updated = await this.alegraService.updateItem(itemId, {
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
      await invalidateAllCourseCaches(this.kvCache, course.slug);
      return { synced: true, alegraItemId: itemId, error: null };
    }

    const created = await this.alegraService.createItem({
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
    await invalidateAllCourseCaches(this.kvCache, course.slug);

    return { synced: true, alegraItemId: course.alegraItemId, error: null };
  }

  async linkAlegraItem(dto: LinkAlegraItemDto, actorId = "") {
    const live = await this.alegraService.getItemById(dto.alegraItemId);
    if (!live.ok || !live.item) {
      throw new NotFoundException(
        "No se encontró el ítem solicitado en Alegra",
      );
    }
    const branches = await this.branchesService.listBranches(true);

    if (dto.entityType === InventoryEntityType.PRODUCT) {
      const product = await this.productModel.findOne({ slug: dto.entitySlug });
      if (!product) throw new NotFoundException("Producto no encontrado");
      if (dto.pullStockFromAlegra !== false) {
        const reservedAll = await aggregatePendingOnlineReservations(
          this.orderModel,
          product.slug,
        );
        await reconcileSingleProductFromAlegraItem({
          product,
          alegraItem: live.item,
          branches,
          pendingReservations:
            reservedAll.get(product.slug) ?? new Map<string, number>(),
          recordMovement: (m) => this.operationsService.recordMovement(m),
          referenceType: InventoryReferenceType.ADMIN_MANUAL,
          referenceId: `LINK-${dto.alegraItemId}`,
        });
      } else {
        product.alegraItemId = dto.alegraItemId;
        product.alegraSyncStatus = AlegraCatalogSyncStatus.SYNCED;
        product.alegraLastSyncedAt = new Date();
        await product.save();
      }
      this.emitSyncAudit(
        "INVENTORY_ALEGRA_ITEM_LINKED",
        actorId,
        "/api/admin/inventory/link",
        {
          entityType: InventoryEntityType.PRODUCT,
          entitySlug: product.slug,
          alegraItemId: dto.alegraItemId,
        },
      );
      await invalidateAllShopCaches(this.kvCache, product.slug);
      return {
        linked: true,
        entitySlug: product.slug,
        alegraItemId: dto.alegraItemId,
      };
    }

    if (dto.entityType === InventoryEntityType.EVENT) {
      const event = await this.eventModel.findOne({ slug: dto.entitySlug });
      if (!event) throw new NotFoundException("Evento no encontrado");
      const syncedOnlineOccupied = await this.countSyncedEventSeats(event.slug);
      await reconcileEventOrCourseFromAlegraItem({
        entityType: InventoryEntityType.EVENT,
        doc: event,
        alegraItem: live.item,
        recordMovement: (m) => this.operationsService.recordMovement(m),
        referenceType: InventoryReferenceType.ADMIN_MANUAL,
        referenceId: `LINK-${dto.alegraItemId}`,
        syncedOnlineOccupied,
      });
      this.emitSyncAudit(
        "INVENTORY_ALEGRA_ITEM_LINKED",
        actorId,
        "/api/admin/inventory/link",
        {
          entityType: InventoryEntityType.EVENT,
          entitySlug: event.slug,
          alegraItemId: dto.alegraItemId,
        },
      );
      await invalidateAllEventCaches(this.kvCache, event.slug);
      return {
        linked: true,
        entitySlug: event.slug,
        alegraItemId: dto.alegraItemId,
      };
    }

    const course = await this.courseModel.findOne({ slug: dto.entitySlug });
    if (!course) throw new NotFoundException("Curso no encontrado");
    const syncedOnlineOccupied = await this.countSyncedCourseSeats(course.slug);
    await reconcileEventOrCourseFromAlegraItem({
      entityType: InventoryEntityType.COURSE,
      doc: course,
      alegraItem: live.item,
      recordMovement: (m) => this.operationsService.recordMovement(m),
      referenceType: InventoryReferenceType.ADMIN_MANUAL,
      referenceId: `LINK-${dto.alegraItemId}`,
      syncedOnlineOccupied,
    });
    this.emitSyncAudit(
      "INVENTORY_ALEGRA_ITEM_LINKED",
      actorId,
      "/api/admin/inventory/link",
      {
        entityType: InventoryEntityType.COURSE,
        entitySlug: course.slug,
        alegraItemId: dto.alegraItemId,
      },
    );
    await invalidateAllCourseCaches(this.kvCache, course.slug);
    return {
      linked: true,
      entitySlug: course.slug,
      alegraItemId: dto.alegraItemId,
    };
  }

  private resolvePreferredCheckoutBranch(
    activeBranches: BranchDocument[],
    preferredBranchId: string | null | undefined,
    fulfillmentType: "SHIPPING" | "PICKUP",
  ): BranchDocument | null {
    if (!preferredBranchId) return null;
    const selected =
      activeBranches.find((b) => String(b._id) === preferredBranchId) ?? null;
    if (!selected) {
      throw new BadRequestException(
        "La sucursal seleccionada no está activa o no existe.",
      );
    }
    if (!selected.isOnlineFulfillmentEnabled) {
      throw new BadRequestException(
        `La sucursal ${selected.name} no está habilitada para despacho de compras en línea.`,
      );
    }
    if (fulfillmentType === "PICKUP" && !selected.allowsPickup) {
      throw new BadRequestException(
        `La sucursal ${selected.name} no tiene habilitada la recogida presencial.`,
      );
    }
    return selected;
  }

  private async reconcileCheckoutItemsLive(
    items: Array<{ productSlug: string; quantity: number }>,
    bySlug: Map<string, ProductDocument>,
    activeBranches: BranchDocument[],
    config: InventorySyncConfigDocument,
  ): Promise<boolean> {
    const shouldCheckLive =
      config.syncEnabled &&
      config.strictLiveCheckOnCheckout &&
      this.alegraService.isAlegraEnabled() &&
      activeBranches.length > 0;
    if (!shouldCheckLive) return false;

    const targetSlugs = Array.from(new Set(items.map((i) => i.productSlug)));
    const pendingBySlug = await aggregatePendingOnlineReservations(
      this.orderModel,
      targetSlugs,
    );
    const seenSlugs = new Set<string>();
    const targets: Array<ProductDocument & { alegraItemId: string }> = [];
    for (const reqItem of items) {
      if (seenSlugs.has(reqItem.productSlug)) continue;
      seenSlugs.add(reqItem.productSlug);
      const product = bySlug.get(reqItem.productSlug);
      if (product?.alegraItemId) {
        targets.push(product as ProductDocument & { alegraItemId: string });
      }
    }

    const results = await Promise.all(
      targets.map(async (product) => {
        const liveRes = await this.alegraService.getItemById(
          product.alegraItemId,
        );
        if (!liveRes.ok || !liveRes.item) {
          if (
            config.strictFailClosedOnAlegraError &&
            (product.stock ?? 0) <= config.lowStockAlertThreshold
          ) {
            throw new ConflictException(
              `No pudimos verificar en tiempo real el inventario de "${product.name}" en punto de venta. Intenta de nuevo en unos segundos.`,
            );
          }
          return false;
        }
        await reconcileSingleProductFromAlegraItem({
          product,
          alegraItem: liveRes.item,
          branches: activeBranches,
          pendingReservations:
            pendingBySlug.get(product.slug) ?? new Map<string, number>(),
          recordMovement: (m) => this.operationsService.recordMovement(m),
          referenceType: InventoryReferenceType.ORDER,
          referenceId: `LIVE-CHECK-${Date.now()}`,
        });
        return true;
      }),
    );

    const alegraChecked = results.some(Boolean);
    if (alegraChecked) {
      await invalidateAllShopCaches(this.kvCache);
    }
    return alegraChecked;
  }

  private branchCanFulfillItems(
    branch: BranchDocument,
    items: Array<{ productSlug: string; quantity: number }>,
    bySlug: Map<string, ProductDocument>,
  ): boolean {
    const bId = String(branch._id);
    return items.every((reqItem) => {
      const p = bySlug.get(reqItem.productSlug);
      if (!p) return false;
      const entry = (p.branchStocks ?? []).find((bs) => bs.branchId === bId);
      if (entry) return entry.available >= reqItem.quantity;
      return (
        (p.branchStocks ?? []).length === 0 &&
        (p.stock ?? 0) >= reqItem.quantity
      );
    });
  }

  private selectDefaultCheckoutBranch(
    activeBranches: BranchDocument[],
    items: Array<{ productSlug: string; quantity: number }>,
    bySlug: Map<string, ProductDocument>,
    fulfillmentType: "SHIPPING" | "PICKUP",
  ): BranchDocument | null {
    if (activeBranches.length === 0) return null;
    const eligibleBranches = activeBranches.filter(
      (b) =>
        b.isOnlineFulfillmentEnabled &&
        (fulfillmentType !== "PICKUP" || b.allowsPickup),
    );
    if (eligibleBranches.length === 0) {
      throw new ConflictException(
        fulfillmentType === "PICKUP"
          ? "No hay sucursales habilitadas para recogida presencial en línea."
          : "No hay sucursales habilitadas para despacho en línea en este momento.",
      );
    }
    return (
      eligibleBranches.find((branch) =>
        this.branchCanFulfillItems(branch, items, bySlug),
      ) ?? eligibleBranches[0]
    );
  }

  private assertBranchHasStockForItems(
    selectedBranch: BranchDocument | null,
    items: Array<{ productSlug: string; quantity: number }>,
    bySlug: Map<string, ProductDocument>,
  ): void {
    if (!selectedBranch) return;
    const branchIdStr = String(selectedBranch._id);
    for (const reqItem of items) {
      const p = bySlug.get(reqItem.productSlug);
      if (!p) continue;
      const stocks = Array.isArray(p.branchStocks) ? p.branchStocks : [];
      if (stocks.length === 0) continue;
      const entry = stocks.find((bs) => bs.branchId === branchIdStr);
      const availableInBranch = entry ? entry.available : 0;
      if (availableInBranch < reqItem.quantity) {
        throw new ConflictException(
          `Stock insuficiente en ${selectedBranch.name} para "${p.name}" (disponible en tiempo real: ${availableInBranch}).`,
        );
      }
    }
  }

  /**
   * REAL-TIME ZERO-OVERSELLING GATEKEEPER FOR ONLINE SHOP CHECKOUT.
   * Queries Alegra live right before stock reservation so POS sales made
   * seconds ago cannot result in online overselling.
   */
  async verifyLiveAvailabilityBeforeCheckout(
    items: Array<{ productSlug: string; quantity: number }>,
    preferredBranchId?: string | null,
    fulfillmentType: "SHIPPING" | "PICKUP" = "SHIPPING",
  ): Promise<LiveCheckoutVerificationResult> {
    const [config, activeBranches] = await Promise.all([
      this.getSyncConfig(),
      this.branchModel
        .find({ status: BranchStatus.ACTIVE })
        .sort({ isDefault: -1, createdAt: 1 })
        .lean(),
    ]);

    const preferredBranch = this.resolvePreferredCheckoutBranch(
      activeBranches,
      preferredBranchId,
      fulfillmentType,
    );

    const slugs = items.map((i) => i.productSlug);
    const products = await this.productModel.find({
      slug: { $in: slugs },
      status: ProductStatus.PUBLISHED,
    });
    const bySlug = new Map(products.map((p) => [p.slug, p]));

    const alegraChecked = await this.reconcileCheckoutItemsLive(
      items,
      bySlug,
      activeBranches,
      config,
    );

    const selectedBranch =
      preferredBranch ??
      this.selectDefaultCheckoutBranch(
        activeBranches,
        items,
        bySlug,
        fulfillmentType,
      );

    this.assertBranchHasStockForItems(selectedBranch, items, bySlug);

    return { branch: selectedBranch, alegraChecked };
  }

  /**
   * REAL-TIME ZERO-OVERSELLING GATEKEEPER FOR EVENT REGISTRATION.
   */
  async verifyLiveEventCapacity(
    eventSlug: string,
    seatsRequested: number,
  ): Promise<void> {
    const [config, event] = await Promise.all([
      this.getSyncConfig(),
      this.eventModel.findOne({ slug: eventSlug }),
    ]);
    if (!event?.maxCapacity || event.maxCapacity <= 0) return;

    if (
      config.syncEnabled &&
      config.strictLiveCheckOnCheckout &&
      event.alegraSyncEnabled !== false &&
      event.alegraItemId &&
      this.alegraService.isAlegraEnabled()
    ) {
      const liveRes = await this.alegraService.getItemById(event.alegraItemId);
      if (liveRes.ok && liveRes.item) {
        const syncedOnlineOccupied = await this.countSyncedEventSeats(
          event.slug,
        );
        await reconcileEventOrCourseFromAlegraItem({
          entityType: InventoryEntityType.EVENT,
          doc: event,
          alegraItem: liveRes.item,
          recordMovement: (m) => this.operationsService.recordMovement(m),
          referenceType: InventoryReferenceType.EVENT_REGISTRATION,
          referenceId: `LIVE-EVT-${event.slug}`,
          syncedOnlineOccupied,
        });
        await invalidateAllEventCaches(this.kvCache, event.slug);
      } else if (config.strictFailClosedOnAlegraError) {
        throw new ConflictException(
          "No pudimos verificar los cupos disponibles en tiempo real con punto de venta. Intenta nuevamente en unos segundos.",
        );
      }
    }

    const remaining = computeRemainingCapacity(
      event.maxCapacity,
      event.registeredCount,
      event.posSoldCount,
    );
    if (remaining !== null && remaining < seatsRequested) {
      throw new BadRequestException(
        remaining === 0
          ? "El evento ha alcanzado su capacidad máxima (incluyendo ventas presenciales)."
          : `Solo quedan ${remaining} cupo(s) disponible(s) para este evento.`,
      );
    }
  }

  /**
   * REAL-TIME ZERO-OVERSELLING GATEKEEPER FOR COURSE ENROLLMENT.
   */
  async verifyLiveCourseCapacity(courseSlug: string): Promise<void> {
    const [config, course] = await Promise.all([
      this.getSyncConfig(),
      this.courseModel.findOne({ slug: courseSlug }),
    ]);
    if (!course?.maxCapacity || course.maxCapacity <= 0) return;

    if (
      config.syncEnabled &&
      config.strictLiveCheckOnCheckout &&
      course.alegraSyncEnabled !== false &&
      course.alegraItemId &&
      this.alegraService.isAlegraEnabled()
    ) {
      const liveRes = await this.alegraService.getItemById(course.alegraItemId);
      if (liveRes.ok && liveRes.item) {
        const syncedOnlineOccupied = await this.countSyncedCourseSeats(
          course.slug,
        );
        await reconcileEventOrCourseFromAlegraItem({
          entityType: InventoryEntityType.COURSE,
          doc: course,
          alegraItem: liveRes.item,
          recordMovement: (m) => this.operationsService.recordMovement(m),
          referenceType: InventoryReferenceType.COURSE_ENROLLMENT,
          referenceId: `LIVE-CRS-${course.slug}`,
          syncedOnlineOccupied,
        });
        await invalidateAllCourseCaches(this.kvCache, course.slug);
      } else if (config.strictFailClosedOnAlegraError) {
        throw new ConflictException(
          "No pudimos verificar los cupos disponibles en tiempo real con punto de venta. Intenta nuevamente en unos segundos.",
        );
      }
    }

    const remaining = computeRemainingCapacity(
      course.maxCapacity,
      course.enrolledCount,
      course.posSoldCount,
    );
    if (remaining !== null && remaining < 1) {
      throw new BadRequestException(
        "El curso ha alcanzado su capacidad máxima (incluyendo ventas presenciales).",
      );
    }
  }

  /**
   * Adjusts Alegra inventory for free online event/course registrations or
   * cancellations of already-synced orders/registrations/enrollments so POS
   * always reflects accurate remaining stock.
   */
  async adjustAlegraItemStockDelta(params: {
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
  }): Promise<string | null> {
    if (
      !params.alegraItemId ||
      params.quantity <= 0 ||
      !this.alegraService.isAlegraEnabled()
    ) {
      return null;
    }

    const res = await this.alegraService.createInventoryAdjustment({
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
    await this.operationsService.recordMovement({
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

  private buildAlegraItemIndex(alegraItems: AlegraItem[]) {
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

  private async reconcileProductsBatch(
    products: ProductDocument[],
    itemsById: Map<string, AlegraItem>,
    itemsByRef: Map<string, AlegraItem>,
    branches: BranchDocument[],
    pendingAll: Map<string, Map<string, number>>,
    refId: string,
  ): Promise<number> {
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
          recordMovement: (m) => this.operationsService.recordMovement(m),
          referenceType: InventoryReferenceType.CRON_RECONCILE,
          referenceId: refId,
        });
        return res.changed ? 1 : 0;
      }),
    );
    return results.reduce<number>((sum, n) => sum + n, 0);
  }

  private async reconcileEventsBatch(
    events: EventDocument[],
    itemsById: Map<string, AlegraItem>,
    itemsByRef: Map<string, AlegraItem>,
    refId: string,
  ): Promise<number> {
    const results = await Promise.all(
      events.map(async (event) => {
        if (event.alegraSyncEnabled === false) return 0;
        const refKey = buildAlegraReference("EVENT", event.slug).toLowerCase();
        const matched =
          (event.alegraItemId
            ? itemsById.get(event.alegraItemId)
            : undefined) ?? itemsByRef.get(refKey);
        if (!matched) return 0;

        const syncedOnlineOccupied = await this.countSyncedEventSeats(
          event.slug,
        );
        const res = await reconcileEventOrCourseFromAlegraItem({
          entityType: InventoryEntityType.EVENT,
          doc: event,
          alegraItem: matched,
          recordMovement: (m) => this.operationsService.recordMovement(m),
          referenceType: InventoryReferenceType.CRON_RECONCILE,
          referenceId: refId,
          syncedOnlineOccupied,
        });
        return res.changed ? 1 : 0;
      }),
    );
    return results.reduce<number>((sum, n) => sum + n, 0);
  }

  private async reconcileCoursesBatch(
    courses: CourseDocument[],
    itemsById: Map<string, AlegraItem>,
    itemsByRef: Map<string, AlegraItem>,
    refId: string,
  ): Promise<number> {
    const results = await Promise.all(
      courses.map(async (course) => {
        if (course.alegraSyncEnabled === false) return 0;
        const refKey = buildAlegraReference(
          "COURSE",
          course.slug,
        ).toLowerCase();
        const matched =
          (course.alegraItemId
            ? itemsById.get(course.alegraItemId)
            : undefined) ?? itemsByRef.get(refKey);
        if (!matched) return 0;

        const syncedOnlineOccupied = await this.countSyncedCourseSeats(
          course.slug,
        );
        const res = await reconcileEventOrCourseFromAlegraItem({
          entityType: InventoryEntityType.COURSE,
          doc: course,
          alegraItem: matched,
          recordMovement: (m) => this.operationsService.recordMovement(m),
          referenceType: InventoryReferenceType.CRON_RECONCILE,
          referenceId: refId,
          syncedOnlineOccupied,
        });
        return res.changed ? 1 : 0;
      }),
    );
    return results.reduce<number>((sum, n) => sum + n, 0);
  }

  private async pollExternalPosSales(
    branches: BranchDocument[],
    products: ProductDocument[],
    events: EventDocument[],
    courses: CourseDocument[],
  ): Promise<number> {
    const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const recentInvoices = await this.alegraService.listRecentInvoices(
      getBogotaIsoDate(yesterday),
    );
    const branchesByWhId = new Map(
      branches
        .filter((b) => b.alegraWarehouseId)
        .map((b) => [String(b.alegraWarehouseId), b]),
    );
    return logExternalPosInvoices({
      invoices: recentInvoices,
      hasKnownInvoice: (id) => this.alegraService.hasKnownInvoice(id),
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
      recordMovement: (m) => this.operationsService.recordMovement(m),
      logger: this.logger,
    });
  }

  /**
   * FULL BIDIRECTIONAL RECONCILIATION (Cron every 2 min + manual trigger).
   * Works even on Alegra plans where /webhooks/subscriptions returns 403!
   */
  async reconcileAllFromAlegra(triggerSource = "manual", actorId = "") {
    const startedAt = Date.now();
    const config = await this.getSyncConfig();
    if (!config.syncEnabled || !this.alegraService.isAlegraEnabled()) {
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
    const hasLockFn = typeof this.configModel.findOneAndUpdate === "function";
    if (hasLockFn) {
      const acquired = await this.configModel.findOneAndUpdate(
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
      const warehouseSync =
        await this.branchesService.syncWarehousesFromAlegra();
      const [branches, alegraItems, products, events, courses, pendingAll] =
        await Promise.all([
          this.branchesService.listBranches(true),
          this.alegraService.listAllItems(),
          this.productModel
            .find({ status: { $ne: ProductStatus.DISCONTINUED } })
            .limit(1000),
          this.eventModel
            .find({
              status: { $in: [EventStatus.PUBLISHED, EventStatus.DRAFT] },
            })
            .limit(500),
          this.courseModel
            .find({
              status: { $in: [CourseStatus.PUBLISHED, CourseStatus.DRAFT] },
            })
            .limit(500),
          aggregatePendingOnlineReservations(this.orderModel),
        ]);

      const { itemsById, itemsByRef } = this.buildAlegraItemIndex(alegraItems);
      const refId = `SYNC-${triggerSource}-${Date.now()}`;

      const [productsUpdated, eventsUpdated, coursesUpdated] =
        await Promise.all([
          this.reconcileProductsBatch(
            products,
            itemsById,
            itemsByRef,
            branches,
            pendingAll,
            refId,
          ),
          this.reconcileEventsBatch(events, itemsById, itemsByRef, refId),
          this.reconcileCoursesBatch(courses, itemsById, itemsByRef, refId),
        ]);

      const posInvoicesDetected = config.posSalesPollingEnabled
        ? await this.pollExternalPosSales(branches, products, events, courses)
        : 0;

      if (productsUpdated > 0) await invalidateAllShopCaches(this.kvCache);
      if (eventsUpdated > 0) await invalidateAllEventCaches(this.kvCache);
      if (coursesUpdated > 0) await invalidateAllCourseCaches(this.kvCache);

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

      await this.configModel.updateOne(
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
        this.emitSyncAudit(
          "INVENTORY_FULL_SYNC_TRIGGERED",
          actorId,
          "/api/admin/inventory/sync/full",
          summary,
        );
      }

      this.logger.log(
        `Alegra inventory sync completed (${sanitizeForLog(triggerSource)}): products=${productsUpdated} events=${eventsUpdated} courses=${coursesUpdated} posMovements=${posInvoicesDetected} (${summary.elapsedMs}ms)`,
      );
      return summary;
    } catch (err: unknown) {
      await this.configModel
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
        await this.configModel
          .updateOne(
            { _id: config._id, reconcileLockUntil: leaseUntil },
            { $set: { reconcileLockUntil: null } },
          )
          .catch(() => {});
      }
    }
  }

  private extractAffectedWebhookItemIds(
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

  private async reconcileWebhookItemId(
    itemId: string,
    branches: BranchDocument[],
    pendingAll: Map<string, Map<string, number>>,
    refId: string,
  ): Promise<void> {
    const [product, event, course] = await Promise.all([
      this.productModel.findOne({ alegraItemId: itemId }),
      this.eventModel.findOne({ alegraItemId: itemId }),
      this.courseModel.findOne({ alegraItemId: itemId }),
    ]);
    if (!product && !event && !course) return;

    const liveRes = await this.alegraService.getItemById(itemId);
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
          recordMovement: (m) => this.operationsService.recordMovement(m),
          referenceType: InventoryReferenceType.ALEGRA_INVOICE,
          referenceId: refId,
        }).then(() => invalidateAllShopCaches(this.kvCache, product.slug)),
      );
    }
    if (event) {
      tasks.push(
        this.countSyncedEventSeats(event.slug)
          .then((syncedOnlineOccupied) =>
            reconcileEventOrCourseFromAlegraItem({
              entityType: InventoryEntityType.EVENT,
              doc: event,
              alegraItem: liveItem,
              recordMovement: (m) => this.operationsService.recordMovement(m),
              referenceType: InventoryReferenceType.ALEGRA_INVOICE,
              referenceId: refId,
              syncedOnlineOccupied,
            }),
          )
          .then(() => invalidateAllEventCaches(this.kvCache, event.slug)),
      );
    }
    if (course) {
      tasks.push(
        this.countSyncedCourseSeats(course.slug)
          .then((syncedOnlineOccupied) =>
            reconcileEventOrCourseFromAlegraItem({
              entityType: InventoryEntityType.COURSE,
              doc: course,
              alegraItem: liveItem,
              recordMovement: (m) => this.operationsService.recordMovement(m),
              referenceType: InventoryReferenceType.ALEGRA_INVOICE,
              referenceId: refId,
              syncedOnlineOccupied,
            }),
          )
          .then(() => invalidateAllCourseCaches(this.kvCache, course.slug)),
      );
    }
    await Promise.all(tasks);
  }

  /**
   * Real-time Alegra webhook handler for POS invoices, item stock updates,
   * inventory adjustments, and warehouse transfers.
   */
  async handleAlegraWebhookInventoryEvent(
    payload: AlegraWebhookPayload,
  ): Promise<void> {
    const config = await this.getSyncConfig();
    if (!config.syncEnabled || !this.alegraService.isAlegraEnabled()) {
      return;
    }

    const affectedItemIds = this.extractAffectedWebhookItemIds(payload);

    if (affectedItemIds.size === 0) {
      if (payload.subject?.toLowerCase().includes("invoice")) {
        // Invoice payload without line items (e.g., POS webhook summary) -> trigger single-flight reconcile
        await this.reconcileAllFromAlegra("webhook-invoice");
      }
      return;
    }

    const [branches, pendingAll] = await Promise.all([
      this.branchesService.listBranches(true),
      aggregatePendingOnlineReservations(this.orderModel),
    ]);
    const refId = `WEBHOOK-${payload.subject ?? "event"}-${Date.now()}`;

    // Process webhook items sequentially to protect Alegra's 150 req/min rate limit.
    await Array.from(affectedItemIds).reduce<Promise<void>>(
      (chain, itemId) =>
        chain.then(() =>
          this.reconcileWebhookItemId(itemId, branches, pendingAll, refId),
        ),
      Promise.resolve(),
    );
  }
}
