import type { Model } from "mongoose";
import { OrderStatus, type OrderDocument } from "../shop/schemas/order.schema";
import type { ShipmentDocument } from "./schemas/shipment.schema";
import {
  mapSkydropxStatusToShipmentStatus,
  sanitizeExternalHttpsUrl,
} from "./skydropx-webhook.helpers";
import {
  ShipmentStatus,
  type QuotedRateView,
  type ShipmentTrackingEventRecord,
  type SkydropxRawShipmentResponse,
} from "./skydropx.types";

function applyMatchedRateMetadata(
  shipment: ShipmentDocument,
  matchedRate?: QuotedRateView | null,
): void {
  if (!matchedRate?.serviceName) return;
  shipment.serviceName = matchedRate.serviceName;
  shipment.serviceCode = matchedRate.serviceCode;
  shipment.estimatedDays = matchedRate.days;
  if (matchedRate.days !== null) {
    shipment.estimatedDeliveryAt = new Date(
      Date.now() + matchedRate.days * 24 * 60 * 60 * 1000,
    );
  }
}

function applySkydropxUrlsAndStatuses(
  shipment: ShipmentDocument,
  attrs: NonNullable<SkydropxRawShipmentResponse["data"]>["attributes"],
  firstPkg:
    | NonNullable<SkydropxRawShipmentResponse["included"]>[number]["attributes"]
    | undefined,
  printingFormat?: string,
): void {
  const trackingNum =
    attrs?.master_tracking_number ||
    attrs?.tracking_number ||
    firstPkg?.tracking_number ||
    null;
  if (trackingNum) shipment.trackingNumber = trackingNum.trim();

  const safeLabelUrl = sanitizeExternalHttpsUrl(
    firstPkg?.label_url ?? attrs?.label_url,
  );
  if (safeLabelUrl) shipment.labelUrl = safeLabelUrl;

  const safeTrackUrl = sanitizeExternalHttpsUrl(
    firstPkg?.tracking_url_provider ?? attrs?.tracking_url_provider,
  );
  if (safeTrackUrl) shipment.trackingUrl = safeTrackUrl;

  if (attrs?.workflow_status) {
    shipment.skydropxWorkflowStatus = attrs.workflow_status;
  }
  const rawTracking = attrs?.tracking_status ?? firstPkg?.tracking_status;
  if (rawTracking) shipment.skydropxTrackingStatus = rawTracking;
  if (attrs?.error_detail) {
    shipment.errorDetail = String(attrs.error_detail).slice(0, 400);
  }
  const fmt = attrs?.printing_format || printingFormat;
  if (fmt) shipment.printingFormat = fmt;

  const mappedStatus = mapSkydropxStatusToShipmentStatus(
    shipment.skydropxTrackingStatus,
    shipment.skydropxWorkflowStatus,
  );
  shipment.status =
    mappedStatus === ShipmentStatus.LABEL_CREATING &&
    (shipment.labelUrl || shipment.trackingNumber)
      ? ShipmentStatus.LABEL_READY
      : mappedStatus;
  if (shipment.status === ShipmentStatus.DELIVERED && !shipment.deliveredAt) {
    shipment.deliveredAt = new Date();
  }
}

export function applySkydropxShipmentSnapshot(
  shipment: ShipmentDocument,
  raw: SkydropxRawShipmentResponse,
  matchedRate?: QuotedRateView | null,
  printingFormat?: string,
): void {
  const data = raw.data;
  const attrs = data?.attributes;
  const firstPkg = raw.included?.find(
    (inc) =>
      inc.type === "package" ||
      inc.type === "packages" ||
      Boolean(inc.attributes?.label_url) ||
      Boolean(inc.attributes?.tracking_number),
  )?.attributes;

  if (data?.id) shipment.skydropxShipmentId = String(data.id);
  const carrier =
    attrs?.carrier_name || attrs?.carrier || matchedRate?.carrierName || null;
  if (carrier) {
    shipment.carrierName = carrier.toLowerCase();
    shipment.carrierDisplayName =
      matchedRate?.carrierDisplayName ||
      carrier.charAt(0).toUpperCase() + carrier.slice(1);
  }
  applyMatchedRateMetadata(shipment, matchedRate);

  const totalNum = Number(attrs?.total ?? Number.NaN);
  if (Number.isFinite(totalNum) && totalNum > 0) {
    shipment.labelPrice = Math.ceil(totalNum);
  } else if (matchedRate?.basePrice) {
    shipment.labelPrice = matchedRate.basePrice;
  }

  applySkydropxUrlsAndStatuses(shipment, attrs, firstPkg, printingFormat);
}

export function appendUniqueTrackingEvent(
  shipment: ShipmentDocument,
  event: ShipmentTrackingEventRecord,
): boolean {
  const exists = shipment.trackingEvents.some(
    (e) => e.eventId === event.eventId,
  );
  if (exists) return false;
  shipment.trackingEvents.push(event);
  shipment.trackingEvents.sort(
    (a, b) =>
      new Date(b.occurredAt).getTime() - new Date(a.occurredAt).getTime(),
  );
  if (shipment.trackingEvents.length > 100) {
    shipment.trackingEvents = shipment.trackingEvents.slice(0, 100);
  }
  return true;
}

export async function syncLinkedShopOrderFromShipment(
  orderModel: Model<OrderDocument>,
  shipment: ShipmentDocument,
): Promise<void> {
  if (!shipment.orderNumber) return;

  const patch: Record<string, unknown> = {
    shipmentId: String(shipment._id),
    shipmentStatus: shipment.status,
  };
  if (shipment.trackingNumber) patch.trackingNumber = shipment.trackingNumber;
  if (shipment.trackingUrl) patch.trackingUrl = shipment.trackingUrl;
  if (shipment.carrierDisplayName || shipment.carrierName) {
    patch.carrierName = shipment.carrierDisplayName || shipment.carrierName;
  }
  if (shipment.serviceName) patch.carrierServiceName = shipment.serviceName;

  const shouldMarkShipped =
    shipment.status === ShipmentStatus.LABEL_READY ||
    shipment.status === ShipmentStatus.PICKUP_SCHEDULED ||
    shipment.status === ShipmentStatus.PICKED_UP ||
    shipment.status === ShipmentStatus.IN_TRANSIT ||
    shipment.status === ShipmentStatus.OUT_FOR_DELIVERY;

  if (shipment.status === ShipmentStatus.DELIVERED) {
    patch.status = OrderStatus.DELIVERED;
    await orderModel.updateOne(
      {
        orderNumber: shipment.orderNumber,
        status: { $in: [OrderStatus.PAID, OrderStatus.SHIPPED] },
      },
      { $set: patch },
    );
    return;
  }

  if (shouldMarkShipped) {
    await orderModel.updateOne(
      { orderNumber: shipment.orderNumber, status: OrderStatus.PAID },
      { $set: { ...patch, status: OrderStatus.SHIPPED } },
    );
    await orderModel.updateOne(
      {
        orderNumber: shipment.orderNumber,
        status: { $ne: OrderStatus.PAID },
      },
      { $set: patch },
    );
    return;
  }

  await orderModel.updateOne(
    { orderNumber: shipment.orderNumber },
    { $set: patch },
  );
}
