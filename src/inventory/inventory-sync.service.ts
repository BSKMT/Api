import { randomUUID } from "node:crypto";
import { Injectable, Logger, OnModuleInit, Optional } from "@nestjs/common";
import { InjectModel } from "@nestjs/mongoose";
import { Model } from "mongoose";
import { Product, ProductDocument } from "../shop/schemas/product.schema";
import { Order, OrderDocument } from "../shop/schemas/order.schema";
import { Event, EventDocument } from "../events/schemas/event.schema";
import {
  EventRegistration,
  EventRegistrationDocument,
} from "../events/schemas/event-registration.schema";
import { Course, CourseDocument } from "../events/schemas/course.schema";
import {
  CourseEnrollment,
  CourseEnrollmentDocument,
} from "../events/schemas/course-enrollment.schema";
import { Branch, BranchDocument } from "./schemas/branch.schema";
import {
  InventoryEntityType,
  InventoryReferenceType,
} from "./schemas/inventory-movement.schema";
import {
  InventorySyncConfig,
  InventorySyncConfigDocument,
} from "./schemas/inventory-sync-config.schema";
import { AlegraService } from "../alegra/alegra.service";
import type { AlegraWebhookPayload } from "../alegra/alegra.interfaces";
import { KvCacheService } from "../kv/kv-cache.service";
import { InventoryBranchesService } from "./inventory-branches.service";
import { InventoryOperationsService } from "./inventory-operations.service";
import {
  LinkAlegraItemDto,
  UpdateInventorySyncConfigDto,
} from "./dto/inventory.dto";
import {
  AuditSeverity,
  SecurityAuditService,
} from "../common/audit/security-audit.service";
import {
  executeGetAlegraDiagnostics,
  executeGetSyncConfig,
  executeResolveDefaultWarehouseId,
  executeUpdateSyncConfig,
} from "./inventory-sync-config.helpers";
import { executeSyncProductToAlegra } from "./inventory-sync-catalog-product.helpers";
import {
  executeSyncCourseToAlegra,
  executeSyncEventToAlegra,
} from "./inventory-sync-catalog-capacity.helpers";
import {
  executeAdjustAlegraItemStockDelta,
  executeLinkAlegraItem,
} from "./inventory-sync-link.helpers";
import {
  executeVerifyLiveAvailabilityBeforeCheckout,
  type LiveCheckoutVerificationResult,
} from "./inventory-sync-checkout-live.helpers";
import {
  countSyncedCourseSeats,
  countSyncedEventSeats,
  executeVerifyLiveCourseCapacity,
  executeVerifyLiveEventCapacity,
} from "./inventory-sync-capacity-live.helpers";
import { executeReconcileAllFromAlegra } from "./inventory-sync-full-reconcile.helpers";
import { executeHandleAlegraWebhookInventoryEvent } from "./inventory-sync-webhook.helpers";

export type { LiveCheckoutVerificationResult } from "./inventory-sync-checkout-live.helpers";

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

  onModuleInit(): void {
    this.alegraService.registerInventoryWebhookHandler((payload) =>
      this.handleAlegraWebhookInventoryEvent(payload),
    );
  }

  async getSyncConfig(): Promise<InventorySyncConfigDocument> {
    return executeGetSyncConfig(this.configModel);
  }

  async updateSyncConfig(
    dto: UpdateInventorySyncConfigDto,
    actorId = "",
  ): Promise<InventorySyncConfigDocument> {
    return executeUpdateSyncConfig({
      branchModel: this.branchModel,
      configModel: this.configModel,
      logger: this.logger,
      getSyncConfig: () => this.getSyncConfig(),
      emitSyncAudit: (eventType, actor, path, details) =>
        this.emitSyncAudit(eventType, actor, path, details),
      dto,
      actorId,
    });
  }

  async getAlegraDiagnostics() {
    return executeGetAlegraDiagnostics({
      configModel: this.configModel,
      alegraService: this.alegraService,
      branchesService: this.branchesService,
      getSyncConfig: () => this.getSyncConfig(),
    });
  }

  private async resolveDefaultWarehouseId(branchId?: string | null) {
    return executeResolveDefaultWarehouseId({
      branchModel: this.branchModel,
      alegraService: this.alegraService,
      branchesService: this.branchesService,
      getSyncConfig: () => this.getSyncConfig(),
      branchId,
    });
  }

  async syncProductToAlegra(slug: string) {
    return executeSyncProductToAlegra({
      productModel: this.productModel,
      alegraService: this.alegraService,
      kvCache: this.kvCache,
      resolveDefaultWarehouseId: (id) => this.resolveDefaultWarehouseId(id),
      slug,
    });
  }

  async syncEventToAlegra(slug: string) {
    return executeSyncEventToAlegra({
      eventModel: this.eventModel,
      alegraService: this.alegraService,
      kvCache: this.kvCache,
      resolveDefaultWarehouseId: (id) => this.resolveDefaultWarehouseId(id),
      slug,
    });
  }

  async syncCourseToAlegra(slug: string) {
    return executeSyncCourseToAlegra({
      courseModel: this.courseModel,
      alegraService: this.alegraService,
      kvCache: this.kvCache,
      resolveDefaultWarehouseId: (id) => this.resolveDefaultWarehouseId(id),
      slug,
    });
  }

  async linkAlegraItem(dto: LinkAlegraItemDto, actorId = "") {
    return executeLinkAlegraItem({
      productModel: this.productModel,
      orderModel: this.orderModel,
      eventModel: this.eventModel,
      courseModel: this.courseModel,
      alegraService: this.alegraService,
      branchesService: this.branchesService,
      operationsService: this.operationsService,
      kvCache: this.kvCache,
      countSyncedEventSeats: (slug) =>
        countSyncedEventSeats(this.eventRegistrationModel, slug),
      countSyncedCourseSeats: (slug) =>
        countSyncedCourseSeats(this.courseEnrollmentModel, slug),
      emitSyncAudit: (eventType, actor, path, details) =>
        this.emitSyncAudit(eventType, actor, path, details),
      dto,
      actorId,
    });
  }

  async verifyLiveAvailabilityBeforeCheckout(
    items: Array<{ productSlug: string; quantity: number }>,
    preferredBranchId?: string | null,
    fulfillmentType: "SHIPPING" | "PICKUP" = "SHIPPING",
  ): Promise<LiveCheckoutVerificationResult> {
    return executeVerifyLiveAvailabilityBeforeCheckout({
      branchModel: this.branchModel,
      productModel: this.productModel,
      orderModel: this.orderModel,
      alegraService: this.alegraService,
      operationsService: this.operationsService,
      kvCache: this.kvCache,
      getSyncConfig: () => this.getSyncConfig(),
      items,
      preferredBranchId,
      fulfillmentType,
    });
  }

  async verifyLiveEventCapacity(
    eventSlug: string,
    seatsRequested: number,
  ): Promise<void> {
    return executeVerifyLiveEventCapacity({
      eventModel: this.eventModel,
      eventRegistrationModel: this.eventRegistrationModel,
      alegraService: this.alegraService,
      operationsService: this.operationsService,
      kvCache: this.kvCache,
      getSyncConfig: () => this.getSyncConfig(),
      eventSlug,
      seatsRequested,
    });
  }

  async verifyLiveCourseCapacity(courseSlug: string): Promise<void> {
    return executeVerifyLiveCourseCapacity({
      courseModel: this.courseModel,
      courseEnrollmentModel: this.courseEnrollmentModel,
      alegraService: this.alegraService,
      operationsService: this.operationsService,
      kvCache: this.kvCache,
      getSyncConfig: () => this.getSyncConfig(),
      courseSlug,
    });
  }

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
    return executeAdjustAlegraItemStockDelta(
      this.alegraService,
      this.operationsService,
      params,
    );
  }

  async reconcileAllFromAlegra(triggerSource = "manual", actorId = "") {
    return executeReconcileAllFromAlegra({
      configModel: this.configModel,
      productModel: this.productModel,
      orderModel: this.orderModel,
      eventModel: this.eventModel,
      courseModel: this.courseModel,
      alegraService: this.alegraService,
      branchesService: this.branchesService,
      operationsService: this.operationsService,
      kvCache: this.kvCache,
      logger: this.logger,
      getSyncConfig: () => this.getSyncConfig(),
      countSyncedEventSeats: (slug) =>
        countSyncedEventSeats(this.eventRegistrationModel, slug),
      countSyncedCourseSeats: (slug) =>
        countSyncedCourseSeats(this.courseEnrollmentModel, slug),
      emitSyncAudit: (eventType, actor, path, details) =>
        this.emitSyncAudit(eventType, actor, path, details),
      triggerSource,
      actorId,
    });
  }

  async handleAlegraWebhookInventoryEvent(
    payload: AlegraWebhookPayload,
  ): Promise<void> {
    return executeHandleAlegraWebhookInventoryEvent({
      productModel: this.productModel,
      orderModel: this.orderModel,
      eventModel: this.eventModel,
      courseModel: this.courseModel,
      alegraService: this.alegraService,
      branchesService: this.branchesService,
      operationsService: this.operationsService,
      kvCache: this.kvCache,
      getSyncConfig: () => this.getSyncConfig(),
      reconcileAllFromAlegra: (source) => this.reconcileAllFromAlegra(source),
      countSyncedEventSeats: (slug) =>
        countSyncedEventSeats(this.eventRegistrationModel, slug),
      countSyncedCourseSeats: (slug) =>
        countSyncedCourseSeats(this.courseEnrollmentModel, slug),
      payload,
    });
  }
}
