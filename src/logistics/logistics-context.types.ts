import type { Logger } from "@nestjs/common";
import type { Model } from "mongoose";
import type { KvCacheService } from "../kv/kv-cache.service";
import type { SecurityAuditService } from "../common/audit/security-audit.service";
import type { ProductDocument } from "../shop/schemas/product.schema";
import type { OrderDocument, OrderStatus } from "../shop/schemas/order.schema";
import type { BranchDocument } from "../inventory/schemas/branch.schema";
import type { UsersService } from "../users/users.service";
import type { NotificationsService } from "../notifications/notifications.service";
import type { BirdRealtimeService } from "../bird/bird-realtime.service";
import type { BirdEmailService } from "../bird/bird-email.service";
import type { ShipmentDocument } from "./schemas/shipment.schema";
import type { ShippingQuotationDocument } from "./schemas/shipping-quotation.schema";
import type { SkydropxHttpClient } from "./skydropx-http.client";
import type { SkydropxConfigService } from "./skydropx-config.service";
import type { QuotedRateView, ShipmentParcelSnapshot } from "./skydropx.types";

export const QUOTATION_TTL_MS = 24 * 60 * 60 * 1000;
export const TRACKING_SWEEP_STALE_MS = 15 * 60 * 1000;
export const LABEL_CREATING_POLL_MS = 15 * 1000;
export const WEBHOOK_DEDUP_TTL_SECONDS = 7 * 24 * 60 * 60;

export interface CheckoutRateValidationContext {
  items?: Array<{ productSlug: string; quantity: number }>;
  itemsSubtotal?: number;
  requirePostalMatch?: boolean;
}

export interface ClaimOrVerifyCheckoutShippingInput {
  userId: string;
  orderNumber: string;
  verifiedRate: VerifiedCheckoutRate | null;
  items: Array<{ productSlug: string; quantity: number }>;
  itemsSubtotal: number;
  requiresShipping: boolean;
  allFreeShipping: boolean;
  membershipLevel: string | null;
}

export interface VerifiedCheckoutRate {
  quotationId: string;
  rateId: string;
  carrierName: string;
  carrierDisplayName: string;
  serviceName: string;
  shippingCost: number;
  estimatedDays: number | null;
  branchId: string | null;
  parcel: ShipmentParcelSnapshot;
  cartFingerprint?: string | null;
  itemsSubtotal?: number | null;
}

export interface QuoteShippingResult {
  quotationId: string;
  origin: {
    city: string;
    department: string;
    postalCode: string;
    branchId: string | null;
  };
  destination: {
    city: string;
    department: string;
    postalCode: string;
    countryCode: string;
  };
  parcel: ShipmentParcelSnapshot;
  freeShippingApplied: boolean;
  rates: QuotedRateView[];
  expiresAt: Date;
}

export interface WebhookProcessResult {
  handled: boolean;
  deduplicated?: boolean;
  shipmentCode?: string;
}

export interface StaffShipmentsFilter {
  status?: unknown;
  sourceType?: unknown;
  branchId?: unknown;
  search?: unknown;
  page?: unknown;
  limit?: unknown;
}

export interface ManualOrderTransitionInput {
  userId: string;
  orderNumber: string;
  status: OrderStatus;
  trackingNumber?: string | null;
  isPickup?: boolean;
}

export interface LogisticsDeps {
  shipmentModel: Model<ShipmentDocument>;
  quotationModel: Model<ShippingQuotationDocument>;
  orderModel: Model<OrderDocument>;
  productModel: Model<ProductDocument>;
  branchModel: Model<BranchDocument>;
  httpClient: SkydropxHttpClient;
  skydropxConfig: SkydropxConfigService;
  securityAudit: SecurityAuditService;
  kvCache?: KvCacheService;
  usersService?: UsersService;
  notificationsService?: NotificationsService;
  realtimeService?: BirdRealtimeService;
  emailService?: BirdEmailService;
  panelUrl: string;
  logger: Logger;
}

export function buildNotificationDeps(deps: LogisticsDeps) {
  return {
    notificationsService: deps.notificationsService,
    realtimeService: deps.realtimeService,
    emailService: deps.emailService,
    usersService: deps.usersService,
    panelUrl: deps.panelUrl,
    logger: deps.logger,
  };
}
