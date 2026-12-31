import { Injectable, Logger, Optional } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { InjectModel } from "@nestjs/mongoose";
import { Model } from "mongoose";
import type { EnvironmentConfig } from "../config/config.interface";
import { KvCacheService } from "../kv/kv-cache.service";
import { SecurityAuditService } from "../common/audit/security-audit.service";
import { Product, ProductDocument } from "../shop/schemas/product.schema";
import { Order, OrderDocument } from "../shop/schemas/order.schema";
import { Branch, BranchDocument } from "../inventory/schemas/branch.schema";
import { UsersService } from "../users/users.service";
import { NotificationsService } from "../notifications/notifications.service";
import { BirdRealtimeService } from "../bird/bird-realtime.service";
import { BirdEmailService } from "../bird/bird-email.service";
import { Shipment, ShipmentDocument } from "./schemas/shipment.schema";
import {
  ShippingQuotation,
  ShippingQuotationDocument,
} from "./schemas/shipping-quotation.schema";
import { SkydropxHttpClient } from "./skydropx-http.client";
import { SkydropxConfigService } from "./skydropx-config.service";
import type { SkydropxAuditContext } from "./skydropx.types";
import type {
  CancelShipmentDto,
  CreateManualShipmentDto,
  PurchaseOrderLabelDto,
  QuoteShippingDto,
  SchedulePickupDto,
} from "./dto/logistics.dto";
import type {
  CheckoutRateValidationContext,
  ClaimOrVerifyCheckoutShippingInput,
  LogisticsDeps,
  ManualOrderTransitionInput,
  QuoteShippingResult,
  StaffShipmentsFilter,
  VerifiedCheckoutRate,
  WebhookProcessResult,
} from "./logistics-context.types";
import * as quoteOps from "./logistics-quotes.helpers";
import * as orderPaidOps from "./logistics-order-paid.helpers";
import * as writeOps from "./logistics-shipments-write.helpers";
import * as pickupCancelOps from "./logistics-pickups-cancel.helpers";
import * as trackingOps from "./logistics-tracking.helpers";
import * as webhookOps from "./logistics-webhook-events.helpers";
import * as memberOps from "./logistics-catalog-member.helpers";
import * as staffQueryOps from "./logistics-staff-queries.helpers";

export type { VerifiedCheckoutRate } from "./logistics-context.types";

@Injectable()
export class LogisticsService {
  private readonly logger = new Logger(LogisticsService.name);
  private readonly panelUrl: string;

  constructor(
    @InjectModel(Shipment.name)
    private readonly shipmentModel: Model<ShipmentDocument>,
    @InjectModel(ShippingQuotation.name)
    private readonly quotationModel: Model<ShippingQuotationDocument>,
    @InjectModel(Order.name)
    private readonly orderModel: Model<OrderDocument>,
    @InjectModel(Product.name)
    private readonly productModel: Model<ProductDocument>,
    @InjectModel(Branch.name)
    private readonly branchModel: Model<BranchDocument>,
    private readonly httpClient: SkydropxHttpClient,
    private readonly skydropxConfig: SkydropxConfigService,
    private readonly configService: ConfigService<EnvironmentConfig>,
    private readonly securityAudit: SecurityAuditService,
    @Optional() private readonly kvCache?: KvCacheService,
    @Optional() private readonly usersService?: UsersService,
    @Optional() private readonly notificationsService?: NotificationsService,
    @Optional() private readonly realtimeService?: BirdRealtimeService,
    @Optional() private readonly emailService?: BirdEmailService,
  ) {
    this.panelUrl =
      this.configService.get<string>("PANEL_URL", { infer: true })?.trim() ||
      "https://dash.bskmt.com";
  }

  private get deps(): LogisticsDeps {
    return {
      shipmentModel: this.shipmentModel,
      quotationModel: this.quotationModel,
      orderModel: this.orderModel,
      productModel: this.productModel,
      branchModel: this.branchModel,
      httpClient: this.httpClient,
      skydropxConfig: this.skydropxConfig,
      securityAudit: this.securityAudit,
      kvCache: this.kvCache,
      usersService: this.usersService,
      notificationsService: this.notificationsService,
      realtimeService: this.realtimeService,
      emailService: this.emailService,
      panelUrl: this.panelUrl,
      logger: this.logger,
    };
  }

  quoteShipping(
    actorUserId: string,
    dto: QuoteShippingDto,
    isStaffContext = false,
    enforcedBranchId: string | null = null,
  ): Promise<QuoteShippingResult> {
    return quoteOps.executeQuoteShipping(
      this.deps,
      actorUserId,
      dto,
      isStaffContext,
      enforcedBranchId,
    );
  }

  validateCheckoutRate(
    userId: string,
    quotationId: string,
    rateId: string,
    destinationPostalCode?: string | null,
    checkoutContext?: CheckoutRateValidationContext,
  ): Promise<VerifiedCheckoutRate> {
    return quoteOps.executeValidateCheckoutRate(
      this.deps,
      userId,
      quotationId,
      rateId,
      destinationPostalCode,
      checkoutContext,
    );
  }

  claimOrVerifyCheckoutShipping(
    input: ClaimOrVerifyCheckoutShippingInput,
  ): Promise<void> {
    return quoteOps.executeClaimOrVerifyCheckoutShipping(this.deps, input);
  }

  releaseCheckoutQuotation(
    quotationId: string,
    orderNumber: string,
  ): Promise<void> {
    return quoteOps.executeReleaseCheckoutQuotation(
      this.deps,
      quotationId,
      orderNumber,
    );
  }

  onShopOrderPaid(order: OrderDocument): Promise<void> {
    return orderPaidOps.executeOnShopOrderPaid(this.deps, order);
  }

  purchaseLabelForOrder(
    orderNumber: string,
    dto: PurchaseOrderLabelDto,
    actorId: string,
    enforcedBranchId: string | null,
    auditCtx: SkydropxAuditContext,
  ): Promise<Record<string, unknown>> {
    return writeOps.executePurchaseLabelForOrder(
      this.deps,
      orderNumber,
      dto,
      actorId,
      enforcedBranchId,
      auditCtx,
    );
  }

  createManualShipment(
    dto: CreateManualShipmentDto,
    actorId: string,
    enforcedBranchId: string | null,
    auditCtx: SkydropxAuditContext,
  ): Promise<Record<string, unknown>> {
    return writeOps.executeCreateManualShipment(
      this.deps,
      dto,
      actorId,
      enforcedBranchId,
      auditCtx,
    );
  }

  syncShipmentTracking(
    shipmentIdOrCode: string,
    enforcedBranchId?: string | null,
  ): Promise<Record<string, unknown>> {
    return trackingOps.executeSyncShipmentTracking(
      this.deps,
      shipmentIdOrCode,
      enforcedBranchId,
    );
  }

  processWebhookEvent(
    rawBody: Buffer | string,
    payload: Record<string, unknown>,
  ): Promise<WebhookProcessResult> {
    return webhookOps.executeProcessWebhookEvent(this.deps, rawBody, payload);
  }

  sweepActiveShipments(): Promise<{ checked: number; updated: number }> {
    return trackingOps.executeSweepActiveShipments(this.deps);
  }

  getPickupCoverage(
    shipmentIdOrCode: string,
    enforcedBranchId: string | null,
  ): Promise<Record<string, unknown>> {
    return pickupCancelOps.executeGetPickupCoverage(
      this.deps,
      shipmentIdOrCode,
      enforcedBranchId,
    );
  }

  schedulePickup(
    shipmentIdOrCode: string,
    dto: SchedulePickupDto,
    actorId: string,
    enforcedBranchId: string | null,
    auditCtx: SkydropxAuditContext,
  ): Promise<Record<string, unknown>> {
    return pickupCancelOps.executeSchedulePickup(
      this.deps,
      shipmentIdOrCode,
      dto,
      actorId,
      enforcedBranchId,
      auditCtx,
    );
  }

  cancelShipment(
    shipmentIdOrCode: string,
    dto: CancelShipmentDto,
    actorId: string,
    enforcedBranchId: string | null,
    auditCtx: SkydropxAuditContext,
  ): Promise<Record<string, unknown>> {
    return pickupCancelOps.executeCancelShipment(
      this.deps,
      shipmentIdOrCode,
      dto,
      actorId,
      enforcedBranchId,
      auditCtx,
    );
  }

  getLabelPdfBuffer(
    shipmentIdOrCode: string,
    enforcedBranchId: string | null,
  ): Promise<{ buffer: Buffer; filename: string }> {
    return writeOps.executeGetLabelPdfBuffer(
      this.deps,
      shipmentIdOrCode,
      enforcedBranchId,
    );
  }

  addInternalNote(
    shipmentIdOrCode: string,
    note: string,
    authorId: string,
    authorName: string,
    enforcedBranchId: string | null,
  ): Promise<Record<string, unknown>> {
    return writeOps.executeAddInternalNote(
      this.deps,
      shipmentIdOrCode,
      note,
      authorId,
      authorName,
      enforcedBranchId,
    );
  }

  lookupPostalCode(postalCode: string) {
    return memberOps.executeLookupPostalCode(this.deps, postalCode);
  }

  listCatalogPackagings(query?: string) {
    return memberOps.executeListCatalogPackagings(this.deps, query);
  }

  listCatalogConsignmentNotes(query?: string) {
    return memberOps.executeListCatalogConsignmentNotes(this.deps, query);
  }

  listCarrierServices() {
    return memberOps.executeListCarrierServices(this.deps);
  }

  getMemberShipments(userId: string) {
    return memberOps.executeGetMemberShipments(this.deps, userId);
  }

  getMemberShipmentDetail(userId: string, reference: string) {
    return memberOps.executeGetMemberShipmentDetail(
      this.deps,
      userId,
      reference,
    );
  }

  refreshMemberShipment(userId: string, reference: string) {
    return memberOps.executeRefreshMemberShipment(this.deps, userId, reference);
  }

  listStaffShipments(
    filters: StaffShipmentsFilter,
    enforcedBranchId: string | null,
  ) {
    return staffQueryOps.executeListStaffShipments(
      this.deps,
      filters,
      enforcedBranchId,
    );
  }

  getStaffShipmentDetail(
    shipmentIdOrCode: string,
    enforcedBranchId: string | null,
  ) {
    return staffQueryOps.executeGetStaffShipmentDetail(
      this.deps,
      shipmentIdOrCode,
      enforcedBranchId,
    );
  }

  getAdminMetrics() {
    return staffQueryOps.executeGetAdminMetrics(this.deps);
  }

  notifyManualOrderTransition(
    params: ManualOrderTransitionInput,
  ): Promise<void> {
    return orderPaidOps.executeNotifyManualOrderTransition(this.deps, params);
  }
}
