export enum ShipmentSourceType {
  SHOP_ORDER = "SHOP_ORDER",
  MEMBERSHIP_KIT = "MEMBERSHIP_KIT",
  EVENT_MERCH = "EVENT_MERCH",
  MANUAL_DISPATCH = "MANUAL_DISPATCH",
}

export enum ShipmentStatus {
  QUOTE_PENDING = "QUOTE_PENDING",
  ORDER_SYNCED = "ORDER_SYNCED",
  LABEL_CREATING = "LABEL_CREATING",
  LABEL_READY = "LABEL_READY",
  PICKUP_SCHEDULED = "PICKUP_SCHEDULED",
  PICKED_UP = "PICKED_UP",
  IN_TRANSIT = "IN_TRANSIT",
  OUT_FOR_DELIVERY = "OUT_FOR_DELIVERY",
  DELIVERED = "DELIVERED",
  EXCEPTION = "EXCEPTION",
  RETURNED = "RETURNED",
  CANCELLED = "CANCELLED",
  ERROR = "ERROR",
}

export type SkydropxEnvironment = "sandbox" | "production";
export type SkydropxPrintingFormat = "standard" | "thermal";
export type TrackingEventSource =
  "skydropx_webhook" | "skydropx_poll" | "staff_manual" | "system";

export interface StructuredShippingAddress {
  name: string;
  company?: string | null;
  street1: string;
  apartmentNumber?: string | null;
  areaLevel1: string; // Departamento / Estado
  areaLevel2: string; // Ciudad / Municipio
  areaLevel3?: string | null; // Barrio / Colonia (optional in CO)
  postalCode: string; // 6-digit CO postal code
  countryCode: string; // ISO-3166-1 alpha-2 ("CO")
  phone: string;
  email: string;
  reference: string; // Landmark (max 30 origin / 40 destination)
  skydropxAddressTemplateId?: string | null;
}

export interface ShipmentRecipientSummary {
  maskedName: string;
  city: string;
  department: string;
  postalCode: string;
  countryCode: string;
}

export interface ShipmentOriginSnapshot {
  branchId: string | null;
  branchCode: string | null;
  branchName: string | null;
  street1: string;
  city: string;
  department: string;
  postalCode: string;
  countryCode: string;
  skydropxAddressTemplateId: string | null;
}

export interface ShipmentParcelSnapshot {
  weightKg: number;
  lengthCm: number;
  widthCm: number;
  heightCm: number;
  declaredAmount: number;
  packageType: string;
  consignmentNote: string;
  packageContent: string;
  itemsCount: number;
}

export interface ShipmentTrackingEventRecord {
  eventId: string;
  status: ShipmentStatus;
  rawStatus: string | null;
  description: string;
  location: string | null;
  occurredAt: Date;
  source: TrackingEventSource;
}

export interface ShipmentInternalNote {
  note: string;
  authorId: string;
  authorName: string;
  createdAt: Date;
}

export interface QuotedRateView {
  rateId: string;
  carrierName: string;
  carrierDisplayName: string;
  serviceName: string;
  serviceCode: string;
  currency: string;
  basePrice: number;
  finalPriceCop: number;
  days: number | null;
  pickup: boolean;
  pickupAutomatic: boolean;
  officeDelivery: boolean;
  officeDeliveryOnly: boolean;
  requiresOriginVerification: boolean;
  purchasable: boolean;
  protectionValueTotal: number;
  totalWithProtection: number;
  isCheapest?: boolean;
  isFastest?: boolean;
}

export type SkydropxNumericValue = string | number | null;

export interface SkydropxRawRate {
  id?: string;
  success?: boolean;
  provider_name?: string;
  provider_display_name?: string;
  provider_service_name?: string;
  provider_service_code?: string;
  status?: string;
  currency_code?: string | null;
  amount?: SkydropxNumericValue;
  service_fee?: SkydropxNumericValue;
  total?: SkydropxNumericValue;
  days?: number | null;
  weight?: number | null;
  protection_value_total?: SkydropxNumericValue;
  total_value_with_protection?: SkydropxNumericValue;
  pickup?: boolean;
  pickup_automatic?: boolean;
  office_delivery?: boolean;
  office_delivery_only?: boolean;
  requires_origin_verification?: boolean;
  mcp_purchasable?: boolean;
  error_messages?: unknown;
}

export interface SkydropxRawQuotation {
  id?: string;
  is_completed?: boolean;
  rates?: SkydropxRawRate[];
  packages?: unknown[];
  requires_origin_verification?: boolean;
}

export interface SkydropxRawShipmentIncluded {
  id?: string;
  type?: string;
  attributes?: {
    tracking_number?: string | null;
    tracking_url_provider?: string | null;
    label_url?: string | null;
    tracking_status?: string | null;
    package_number?: number | null;
    [key: string]: unknown;
  };
}

export interface SkydropxRawShipmentData {
  id?: string;
  type?: string;
  attributes?: {
    carrier_name?: string | null;
    carrier?: string | null;
    workflow_status?: string | null;
    tracking_status?: string | null;
    payment_status?: string | null;
    total?: SkydropxNumericValue;
    master_tracking_number?: string | null;
    tracking_number?: string | null;
    tracking_url_provider?: string | null;
    label_url?: string | null;
    printing_format?: string | null;
    error_detail?: string | null;
    [key: string]: unknown;
  };
  relationships?: Record<string, unknown>;
}

export interface SkydropxRawShipmentResponse {
  data?: SkydropxRawShipmentData;
  included?: SkydropxRawShipmentIncluded[];
  warnings?: unknown[];
}

export interface SkydropxRawTrackingEvent {
  id?: string;
  date?: string;
  datetime?: string;
  created_at?: string;
  occurred_at?: string;
  description?: string;
  message?: string;
  location?: string | null;
  city?: string | null;
  status?: string | null;
  tracking_status?: string | null;
  attributes?: {
    date?: string;
    description?: string;
    location?: string | null;
    status?: string | null;
  };
}

export interface SkydropxAuditContext {
  requestId: string;
  clientIp: string;
  userAgent?: string | null;
  path: string;
  method: string;
}

export const TERMINAL_SHIPMENT_STATUSES = new Set<ShipmentStatus>([
  ShipmentStatus.DELIVERED,
  ShipmentStatus.CANCELLED,
  ShipmentStatus.RETURNED,
]);
