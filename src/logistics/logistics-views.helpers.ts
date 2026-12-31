import { decryptSensitiveField } from "../common/crypto/field-encryption.helper";
import {
  OrderFulfillmentType,
  OrderStatus,
  type Order,
} from "../shop/schemas/order.schema";
import type { Shipment, ShipmentDocument } from "./schemas/shipment.schema";
import { maskRecipientName } from "./logistics-parcel.helpers";
import {
  ShipmentSourceType,
  ShipmentStatus,
  type StructuredShippingAddress,
} from "./skydropx.types";

/**
 * Member-safe projection: NEVER returns internalNotes, labelUrl, or raw encrypted blobs.
 */
export function formatMemberShipmentView(s: Shipment) {
  return {
    shipmentCode: s.shipmentCode,
    sourceType: s.sourceType,
    orderNumber: s.orderNumber,
    relatedReference: s.relatedReference,
    status: s.status,
    carrierName: s.carrierName,
    carrierDisplayName: s.carrierDisplayName,
    serviceName: s.serviceName,
    trackingNumber: s.trackingNumber,
    trackingUrl: s.trackingUrl,
    estimatedDays: s.estimatedDays,
    estimatedDeliveryAt: s.estimatedDeliveryAt,
    quotedPrice: s.quotedPrice,
    currency: s.currency,
    recipientSummary: s.recipientSummary,
    originCity: s.originSnapshot?.city ?? "Bogotá D.C.",
    originBranchName: s.branchName ?? s.originSnapshot?.branchName ?? null,
    parcel: s.parcel
      ? {
          weightKg: s.parcel.weightKg,
          itemsCount: s.parcel.itemsCount,
          packageContent: s.parcel.packageContent,
        }
      : null,
    trackingEvents: s.trackingEvents ?? [],
    lastTrackingSyncAt: s.lastTrackingSyncAt,
    deliveredAt: s.deliveredAt,
    createdAt: s.createdAt ?? null,
    updatedAt: s.updatedAt ?? null,
  };
}

export function formatFallbackOrderShipmentView(order: Order) {
  let fallbackStatus = ShipmentStatus.ORDER_SYNCED;
  if (order.status === OrderStatus.DELIVERED) {
    fallbackStatus = ShipmentStatus.DELIVERED;
  } else if (order.status === OrderStatus.SHIPPED) {
    fallbackStatus = ShipmentStatus.IN_TRANSIT;
  } else if (order.status === OrderStatus.CANCELLED) {
    fallbackStatus = ShipmentStatus.CANCELLED;
  }

  return {
    shipmentCode: order.orderNumber,
    sourceType: ShipmentSourceType.SHOP_ORDER,
    orderNumber: order.orderNumber,
    status: fallbackStatus,
    fulfillmentType: order.fulfillmentType ?? OrderFulfillmentType.SHIPPING,
    carrierName: order.carrierName ?? null,
    carrierDisplayName: order.carrierName ?? null,
    serviceName: order.carrierServiceName ?? null,
    trackingNumber: order.trackingNumber ?? null,
    trackingUrl: order.trackingUrl ?? null,
    estimatedDays: order.estimatedDeliveryDays ?? null,
    estimatedDeliveryAt: null,
    quotedPrice: order.shippingCost ?? 0,
    recipientSummary: order.shippingDestination
      ? {
          maskedName: maskRecipientName(
            order.shippingDestination.recipientName || "Miembro BSK",
          ),
          city: order.shippingDestination.city || "",
          department: order.shippingDestination.department || "",
          postalCode: order.shippingDestination.postalCode || "",
          countryCode: order.shippingDestination.countryCode || "CO",
        }
      : null,
    originCity: order.branchName ?? "Bogotá D.C.",
    trackingEvents: [],
    lastTrackingSyncAt: null,
    createdAt: (order as unknown as { createdAt?: Date }).createdAt ?? null,
    updatedAt: (order as unknown as { updatedAt?: Date }).updatedAt ?? null,
  };
}

/**
 * Staff/Admin projection: decrypts full recipient PII ONLY on detail views for active/non-cancelled
 * shipments (NIST CSF 2.0 PR.DS-01 PII minimization).
 */
export function formatStaffShipmentView(
  s: ShipmentDocument | Shipment,
  includeDetailPii: boolean,
): Record<string, unknown> {
  const plain =
    typeof (s as ShipmentDocument).toObject === "function"
      ? ((s as ShipmentDocument).toObject() as Shipment & {
          _id?: string | { toHexString?: () => string };
        })
      : (s as Shipment & {
          _id?: string | { toHexString?: () => string };
        });

  let resolvedId = "";
  if (typeof plain._id === "string") {
    resolvedId = plain._id;
  } else if (typeof plain._id?.toHexString === "function") {
    resolvedId = plain._id.toHexString();
  }

  const canDecryptDestination =
    includeDetailPii &&
    Boolean(plain.recipientPiiEncrypted) &&
    plain.status !== ShipmentStatus.CANCELLED;

  const destination = canDecryptDestination
    ? decryptSensitiveField<StructuredShippingAddress>(
        plain.recipientPiiEncrypted,
      )
    : null;

  return {
    _id: resolvedId,
    shipmentCode: plain.shipmentCode,
    sourceType: plain.sourceType,
    orderNumber: plain.orderNumber,
    orderId: plain.orderId,
    relatedReference: plain.relatedReference,
    userId: plain.userId,
    branchId: plain.branchId,
    branchCode: plain.branchCode,
    branchName: plain.branchName,
    skydropxQuotationId: plain.skydropxQuotationId,
    skydropxRateId: plain.skydropxRateId,
    skydropxOrderId: plain.skydropxOrderId,
    skydropxShipmentId: plain.skydropxShipmentId,
    skydropxPickupId: plain.skydropxPickupId,
    carrierName: plain.carrierName,
    carrierDisplayName: plain.carrierDisplayName,
    serviceName: plain.serviceName,
    serviceCode: plain.serviceCode,
    currency: plain.currency,
    quotedPrice: plain.quotedPrice,
    labelPrice: plain.labelPrice,
    estimatedDays: plain.estimatedDays,
    estimatedDeliveryAt: plain.estimatedDeliveryAt,
    status: plain.status,
    skydropxWorkflowStatus: plain.skydropxWorkflowStatus,
    skydropxTrackingStatus: plain.skydropxTrackingStatus,
    trackingNumber: plain.trackingNumber,
    trackingUrl: plain.trackingUrl,
    hasLabelPdf: Boolean(plain.labelUrl),
    printingFormat: plain.printingFormat,
    errorDetail: plain.errorDetail,
    recipientSummary: plain.recipientSummary,
    ...(includeDetailPii ? { destination } : {}),
    originSnapshot: plain.originSnapshot,
    parcel: plain.parcel,
    trackingEvents: plain.trackingEvents ?? [],
    lastTrackingSyncAt: plain.lastTrackingSyncAt,
    deliveredAt: plain.deliveredAt,
    cancelledAt: plain.cancelledAt,
    cancellationReason: plain.cancellationReason,
    pickupScheduledFrom: plain.pickupScheduledFrom,
    pickupScheduledTo: plain.pickupScheduledTo,
    pickupStatus: plain.pickupStatus,
    internalNotes: includeDetailPii ? (plain.internalNotes ?? []) : [],
    createdAt: plain.createdAt ?? null,
    updatedAt: plain.updatedAt ?? null,
  };
}
