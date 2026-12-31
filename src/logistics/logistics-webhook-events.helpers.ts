import { sanitizeForLog } from "../common/utils/log-redact.util";
import type { ShipmentDocument } from "./schemas/shipment.schema";
import {
  computeWebhookDedupHash,
  extractSkydropxWebhookEvent,
  mapSkydropxStatusToShipmentStatus,
  type ParsedSkydropxWebhookEvent,
} from "./skydropx-webhook.helpers";
import {
  appendUniqueTrackingEvent,
  syncLinkedShopOrderFromShipment,
} from "./logistics-shipment-state.helpers";
import { notifyIfShipmentStatusChanged } from "./logistics-tracking.helpers";
import {
  WEBHOOK_DEDUP_TTL_SECONDS,
  type LogisticsDeps,
} from "./logistics-context.types";
import { ShipmentStatus, TERMINAL_SHIPMENT_STATUSES } from "./skydropx.types";

async function findShipmentForWebhook(
  deps: LogisticsDeps,
  parsed: ParsedSkydropxWebhookEvent,
): Promise<ShipmentDocument | null> {
  const orFilters: Record<string, unknown>[] = [];
  if (parsed.skydropxShipmentId) {
    orFilters.push({ skydropxShipmentId: parsed.skydropxShipmentId });
  }
  if (parsed.trackingNumber) {
    orFilters.push({ trackingNumber: parsed.trackingNumber });
  }
  if (parsed.skydropxOrderId) {
    orFilters.push({ skydropxOrderId: parsed.skydropxOrderId });
  }
  if (parsed.skydropxPickupId) {
    orFilters.push({ skydropxPickupId: parsed.skydropxPickupId });
  }
  if (orFilters.length === 0) return null;
  return deps.shipmentModel.findOne({ $or: orFilters });
}

function applyPickupWebhookUpdate(
  shipment: ShipmentDocument,
  parsed: ParsedSkydropxWebhookEvent,
): void {
  const rawPickupStatus = (parsed.trackingStatus ?? "").toLowerCase().trim();
  if (rawPickupStatus) {
    shipment.pickupStatus = rawPickupStatus;
  }
  if (
    (rawPickupStatus === "collected" || rawPickupStatus === "colleted") &&
    !TERMINAL_SHIPMENT_STATUSES.has(shipment.status) &&
    shipment.status === ShipmentStatus.LABEL_READY
  ) {
    shipment.status = ShipmentStatus.PICKED_UP;
  }
}

function applyWebhookMetadataFields(
  shipment: ShipmentDocument,
  parsed: ParsedSkydropxWebhookEvent,
): void {
  if (parsed.trackingNumber && !shipment.trackingNumber) {
    shipment.trackingNumber = parsed.trackingNumber;
  }
  if (parsed.labelUrl) shipment.labelUrl = parsed.labelUrl;
  if (parsed.trackingUrl) shipment.trackingUrl = parsed.trackingUrl;
  if (parsed.workflowStatus) {
    shipment.skydropxWorkflowStatus = parsed.workflowStatus;
  }
}

function applyTrackingWebhookStatusUpdate(
  shipment: ShipmentDocument,
  parsed: ParsedSkydropxWebhookEvent,
): void {
  if (parsed.trackingStatus) {
    shipment.skydropxTrackingStatus = parsed.trackingStatus;
  }
  if (TERMINAL_SHIPMENT_STATUSES.has(shipment.status)) {
    return;
  }
  shipment.status = mapSkydropxStatusToShipmentStatus(
    parsed.trackingStatus ?? shipment.skydropxTrackingStatus,
    parsed.workflowStatus ?? shipment.skydropxWorkflowStatus,
  );
}

function applyTerminalWebhookTimestamps(
  shipment: ShipmentDocument,
  occurredAt: Date,
): void {
  if (shipment.status === ShipmentStatus.DELIVERED && !shipment.deliveredAt) {
    shipment.deliveredAt = occurredAt;
  }
  if (shipment.status === ShipmentStatus.CANCELLED && !shipment.cancelledAt) {
    shipment.cancelledAt = occurredAt;
  }
}

function applyParsedWebhookToShipment(
  shipment: ShipmentDocument,
  parsed: ParsedSkydropxWebhookEvent,
  dedupHash: string,
): void {
  applyWebhookMetadataFields(shipment, parsed);

  if (parsed.isPickupEvent) {
    applyPickupWebhookUpdate(shipment, parsed);
  } else {
    applyTrackingWebhookStatusUpdate(shipment, parsed);
  }
  applyTerminalWebhookTimestamps(shipment, parsed.occurredAt);

  const fallbackStatusLabel =
    parsed.trackingStatus || parsed.workflowStatus || shipment.status;
  appendUniqueTrackingEvent(shipment, {
    eventId: `wh:${dedupHash.slice(0, 20)}`,
    status: shipment.status,
    rawStatus: parsed.trackingStatus ?? parsed.workflowStatus,
    description: (
      parsed.description ||
      `Actualización automática Skydropx (${fallbackStatusLabel})`
    ).slice(0, 300),
    location: parsed.location ? parsed.location.slice(0, 120) : null,
    occurredAt: parsed.occurredAt,
    source: "skydropx_webhook",
  });
  shipment.lastTrackingSyncAt = new Date();
}

export async function executeProcessWebhookEvent(
  deps: LogisticsDeps,
  rawBody: Buffer | string,
  payload: Record<string, unknown>,
): Promise<{
  handled: boolean;
  deduplicated?: boolean;
  shipmentCode?: string;
}> {
  const dedupHash = computeWebhookDedupHash(rawBody);
  const dedupKey = `skydropx:wh:dedup:${dedupHash}`;

  if (deps.kvCache) {
    const seen = await deps.kvCache
      .get<boolean>(dedupKey, true)
      .catch(() => false);
    if (seen) return { handled: true, deduplicated: true };
    await deps.kvCache
      .set(dedupKey, true, WEBHOOK_DEDUP_TTL_SECONDS, true)
      .catch(() => {});
  }

  try {
    const parsed = extractSkydropxWebhookEvent(payload);
    const shipment = await findShipmentForWebhook(deps, parsed);
    if (!shipment) {
      deps.logger.debug(
        `Skydropx webhook for untracked shipment (event=${sanitizeForLog(parsed.eventType)})`,
      );
      return { handled: false };
    }

    const previousStatus = shipment.status;
    applyParsedWebhookToShipment(shipment, parsed, dedupHash);
    await shipment.save();
    await syncLinkedShopOrderFromShipment(deps.orderModel, shipment);
    await notifyIfShipmentStatusChanged(
      deps,
      shipment,
      previousStatus,
      parsed.location,
      parsed.description,
    );

    return { handled: true, shipmentCode: shipment.shipmentCode };
  } catch (err) {
    if (deps.kvCache) {
      await deps.kvCache.delete(dedupKey, true).catch(() => {});
    }
    throw err;
  }
}
