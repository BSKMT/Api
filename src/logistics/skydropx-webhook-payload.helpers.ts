import { ShipmentStatus } from "./skydropx.types";

/**
 * Validates that an external tracking/carrier URL is safe HTTPS with no userInfo.
 */
export function sanitizeExternalHttpsUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 1000) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:") return null;
    if (parsed.username || parsed.password) return null;
    const host = parsed.hostname.toLowerCase();
    if (
      !host ||
      host === "localhost" ||
      host === "127.0.0.1" ||
      host === "::1" ||
      /^(10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host)
    ) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

function matchTerminalOrExceptionStatus(
  tr: string,
  wf: string,
): ShipmentStatus | null {
  if (
    wf === "cancelled" ||
    wf === "canceled" ||
    tr === "cancelled" ||
    tr === "canceled"
  ) {
    return ShipmentStatus.CANCELLED;
  }
  if (wf === "error" || wf === "failed" || tr === "error" || tr === "failed") {
    return ShipmentStatus.ERROR;
  }
  if (tr === "delivered" || tr === "entregado" || tr.includes("delivered")) {
    return ShipmentStatus.DELIVERED;
  }
  if (
    tr === "in_return" ||
    tr === "returned" ||
    tr === "return_to_sender" ||
    tr.includes("return") ||
    tr.includes("devuelto")
  ) {
    return ShipmentStatus.RETURNED;
  }
  if (
    tr === "exception" ||
    tr === "failed_attempt" ||
    tr === "incident" ||
    tr.includes("delivery_attemp") ||
    tr.includes("novedad") ||
    tr.includes("exception")
  ) {
    return ShipmentStatus.EXCEPTION;
  }
  return null;
}

/**
 * Maps Skydropx `workflow_status` and `tracking_status` strings to BSKMT `ShipmentStatus`.
 */
export function mapSkydropxStatusToShipmentStatus(
  trackingStatus?: string | null,
  workflowStatus?: string | null,
): ShipmentStatus {
  const wf = (workflowStatus ?? "").toLowerCase().trim();
  const tr = (trackingStatus ?? "").toLowerCase().trim();

  const terminalOrException = matchTerminalOrExceptionStatus(tr, wf);
  if (terminalOrException) return terminalOrException;

  if (
    tr === "last_mile" ||
    tr === "out_for_delivery" ||
    tr.includes("out_for_delivery") ||
    tr.includes("reparto")
  ) {
    return ShipmentStatus.OUT_FOR_DELIVERY;
  }
  if (
    tr === "in_transit" ||
    tr === "transit" ||
    tr.includes("transit") ||
    tr.includes("transito")
  ) {
    return ShipmentStatus.IN_TRANSIT;
  }
  if (
    tr === "picked_up" ||
    tr === "pickup" ||
    tr === "collected" ||
    tr === "colleted" ||
    tr.includes("recolect")
  ) {
    return ShipmentStatus.PICKED_UP;
  }
  if (wf === "in_progress" || wf === "pending" || wf === "processing") {
    return ShipmentStatus.LABEL_CREATING;
  }
  return ShipmentStatus.LABEL_READY;
}

export interface ParsedSkydropxWebhookEvent {
  eventType: string;
  isPickupEvent: boolean;
  skydropxShipmentId: string | null;
  skydropxOrderId: string | null;
  skydropxPickupId: string | null;
  trackingNumber: string | null;
  carrierName: string | null;
  workflowStatus: string | null;
  trackingStatus: string | null;
  labelUrl: string | null;
  trackingUrl: string | null;
  description: string | null;
  location: string | null;
  occurredAt: Date;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function pickStr(
  obj: Record<string, unknown> | null,
  ...keys: string[]
): string | null {
  if (!obj) return null;
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "string" && val.trim()) {
      return val.trim();
    }
  }
  return null;
}

function pickId(
  obj: Record<string, unknown> | null,
  ...keys: string[]
): string | null {
  if (!obj) return null;
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "string" && val.trim()) {
      return val.trim();
    }
    if (typeof val === "number" && Number.isFinite(val)) {
      return String(val);
    }
  }
  return null;
}

function extractRelationshipDataId(relValue: unknown): string | null {
  const relRecord = asRecord(relValue);
  if (!relRecord) return null;
  const directData = relRecord.data;
  if (Array.isArray(directData)) {
    return pickId(asRecord(directData[0]), "id");
  }
  return pickId(asRecord(directData), "id") ?? pickId(relRecord, "id");
}

function pickRelationshipId(
  relationships: Record<string, unknown> | null,
  relationKeys: string[],
  flatKeys: string[],
): string | null {
  if (!relationships) return null;
  for (const key of relationKeys) {
    const id = extractRelationshipDataId(relationships[key]);
    if (id) return id;
  }
  return pickId(relationships, ...flatKeys);
}

export function extractSkydropxWebhookEvent(
  payload: Record<string, unknown>,
): ParsedSkydropxWebhookEvent {
  const data = asRecord(payload.data) ?? payload;
  const attrs = asRecord(data.attributes) ?? data;
  const relationships =
    asRecord(data.relationships) ?? asRecord(payload.relationships);
  const shipmentNode = asRecord(payload.shipment) ?? asRecord(data.shipment);
  const trackingNode = asRecord(payload.tracking) ?? asRecord(data.tracking);
  const pickupNode = asRecord(payload.pickup) ?? asRecord(data.pickup);

  const eventType =
    pickStr(payload, "event", "event_type", "type") ??
    pickStr(data, "type") ??
    "shipment.updated";

  const dataType = (pickStr(data, "type") ?? "").toLowerCase();
  const isPickupEvent =
    Boolean(pickupNode) ||
    dataType === "pickup" ||
    dataType === "pickups" ||
    eventType.toLowerCase().includes("pickup");

  const relPickupId = pickRelationshipId(
    relationships,
    ["pickup", "pickups"],
    ["pickup_id"],
  );
  const relShipmentId = pickRelationshipId(
    relationships,
    ["shipment", "shipments"],
    ["shipment_id"],
  );
  const relOrderId = pickRelationshipId(
    relationships,
    ["order", "orders"],
    ["order_id"],
  );

  const skydropxPickupId =
    pickId(pickupNode, "id") ??
    pickId(attrs, "pickup_id") ??
    pickId(data, "pickup_id") ??
    relPickupId ??
    (isPickupEvent ? pickId(data, "id") : null);

  const skydropxShipmentId =
    pickId(shipmentNode, "id") ??
    pickId(attrs, "shipment_id") ??
    pickId(data, "shipment_id") ??
    relShipmentId ??
    (isPickupEvent ? null : pickId(data, "id"));

  const skydropxOrderId =
    pickId(attrs, "order_id") ?? pickId(data, "order_id") ?? relOrderId;

  const trackingNumber =
    pickStr(attrs, "master_tracking_number", "tracking_number") ??
    pickStr(trackingNode, "tracking_number") ??
    pickStr(shipmentNode, "master_tracking_number", "tracking_number");

  const carrierName =
    pickStr(attrs, "carrier_name", "carrier") ??
    pickStr(trackingNode, "carrier_name", "carrier") ??
    pickStr(shipmentNode, "carrier_name");

  const workflowStatus =
    pickStr(attrs, "workflow_status") ??
    pickStr(shipmentNode, "workflow_status");

  const trackingStatus =
    pickStr(attrs, "tracking_status", "current_status", "status") ??
    pickStr(trackingNode, "current_status", "status") ??
    pickStr(pickupNode, "status") ??
    pickStr(shipmentNode, "tracking_status");

  const labelUrl = sanitizeExternalHttpsUrl(
    pickStr(attrs, "label_url") ?? pickStr(shipmentNode, "label_url"),
  );
  const trackingUrl = sanitizeExternalHttpsUrl(
    pickStr(attrs, "tracking_url_provider", "tracking_url") ??
      pickStr(shipmentNode, "tracking_url_provider", "tracking_url"),
  );

  const description =
    pickStr(attrs, "description", "message", "status_detail") ??
    pickStr(trackingNode, "description", "message") ??
    pickStr(pickupNode, "message", "status_detail");

  const location =
    pickStr(attrs, "location", "city") ?? pickStr(trackingNode, "location");

  const rawDate =
    pickStr(attrs, "updated_at", "occurred_at", "date", "created_at") ??
    pickStr(payload, "timestamp", "created_at");
  const parsedDate = rawDate ? new Date(rawDate) : new Date();
  const occurredAt = Number.isNaN(parsedDate.getTime())
    ? new Date()
    : parsedDate;

  return {
    eventType,
    isPickupEvent,
    skydropxShipmentId,
    skydropxOrderId,
    skydropxPickupId,
    trackingNumber,
    carrierName,
    workflowStatus,
    trackingStatus,
    labelUrl,
    trackingUrl,
    description,
    location,
    occurredAt,
  };
}
