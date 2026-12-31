import { createHash } from "node:crypto";
import { ForbiddenException, NotFoundException } from "@nestjs/common";
import { sanitizeForLog } from "../common/utils/log-redact.util";
import type { ShipmentDocument } from "./schemas/shipment.schema";
import { mapSkydropxStatusToShipmentStatus } from "./skydropx-webhook.helpers";
import { dispatchRealtimeShipmentNotification } from "./skydropx-notifications.helper";
import { findShipmentByIdOrCode } from "./logistics-address.helpers";
import {
  appendUniqueTrackingEvent,
  applySkydropxShipmentSnapshot,
  syncLinkedShopOrderFromShipment,
} from "./logistics-shipment-state.helpers";
import { formatStaffShipmentView } from "./logistics-views.helpers";
import {
  buildNotificationDeps,
  LABEL_CREATING_POLL_MS,
  TRACKING_SWEEP_STALE_MS,
  type LogisticsDeps,
} from "./logistics-context.types";
import {
  ShipmentStatus,
  TERMINAL_SHIPMENT_STATUSES,
  type SkydropxRawTrackingEvent,
} from "./skydropx.types";

function extractTrackingEventsList(
  rawData:
    | SkydropxRawTrackingEvent[]
    | {
        current_status?: string;
        tracking_events?: SkydropxRawTrackingEvent[];
      },
): SkydropxRawTrackingEvent[] {
  if (Array.isArray(rawData)) return rawData;
  if (Array.isArray(rawData.tracking_events)) return rawData.tracking_events;
  return [];
}

function ingestPolledTrackingEvents(
  shipment: ShipmentDocument,
  events: SkydropxRawTrackingEvent[],
): { latestLocation: string | null; latestDescription: string | null } {
  for (const ev of events) {
    const evStatus =
      ev.status ?? ev.tracking_status ?? ev.attributes?.status ?? null;
    const evDesc =
      ev.description ??
      ev.message ??
      ev.attributes?.description ??
      "Actualización de la transportadora";
    const evLoc = ev.location ?? ev.city ?? ev.attributes?.location ?? null;
    const evDateStr =
      ev.date ??
      ev.datetime ??
      ev.occurred_at ??
      ev.created_at ??
      ev.attributes?.date;
    const evDate = evDateStr ? new Date(evDateStr) : new Date();
    const occurredAt = Number.isNaN(evDate.getTime()) ? new Date() : evDate;
    const mappedEvStatus = mapSkydropxStatusToShipmentStatus(
      evStatus,
      shipment.skydropxWorkflowStatus,
    );
    const hash = createHash("sha256")
      .update(
        `${shipment.trackingNumber}:${occurredAt.toISOString()}:${evDesc}`,
      )
      .digest("hex")
      .slice(0, 16);

    appendUniqueTrackingEvent(shipment, {
      eventId: ev.id ? `skx:${ev.id}` : `skx:${hash}`,
      status: mappedEvStatus,
      rawStatus: evStatus,
      description: evDesc.slice(0, 300),
      location: evLoc ? evLoc.slice(0, 120) : null,
      occurredAt,
      source: "skydropx_poll",
    });
  }

  if (shipment.trackingEvents.length === 0) {
    return { latestLocation: null, latestDescription: null };
  }
  const newest = shipment.trackingEvents[0];
  if (!TERMINAL_SHIPMENT_STATUSES.has(shipment.status)) {
    shipment.status = newest.status;
  }
  return {
    latestLocation: newest.location,
    latestDescription: newest.description,
  };
}

export async function notifyIfShipmentStatusChanged(
  deps: LogisticsDeps,
  shipment: ShipmentDocument,
  previousStatus: ShipmentStatus,
  location: string | null,
  description: string | null,
): Promise<void> {
  const config = await deps.skydropxConfig.getOrCreateConfig();
  if (
    !config.notifyCustomerOnTrackingChange ||
    !shipment.userId ||
    shipment.status === previousStatus ||
    shipment.lastNotifiedStatus === shipment.status
  ) {
    return;
  }
  shipment.lastNotifiedStatus = shipment.status;
  await shipment.save();
  await dispatchRealtimeShipmentNotification(buildNotificationDeps(deps), {
    userId: shipment.userId,
    shipmentCode: shipment.shipmentCode,
    orderNumber: shipment.orderNumber,
    status: shipment.status,
    carrierDisplayName: shipment.carrierDisplayName,
    trackingNumber: shipment.trackingNumber,
    trackingUrl: shipment.trackingUrl,
    location,
    description,
    estimatedDeliveryAt: shipment.estimatedDeliveryAt,
  });
}

async function pollCarrierTrackingForShipment(
  deps: LogisticsDeps,
  shipment: ShipmentDocument,
): Promise<{
  latestLocation: string | null;
  latestDescription: string | null;
}> {
  if (
    !deps.httpClient.isConfigured() ||
    !shipment.carrierName ||
    !shipment.trackingNumber
  ) {
    return { latestLocation: null, latestDescription: null };
  }
  const trackRes = await deps.httpClient.trackShipment(
    shipment.carrierName,
    shipment.trackingNumber,
  );
  if (!trackRes.ok || !trackRes.data?.data) {
    return { latestLocation: null, latestDescription: null };
  }
  const rawData = trackRes.data.data;
  if (!Array.isArray(rawData) && rawData.current_status) {
    shipment.skydropxTrackingStatus = rawData.current_status;
    shipment.status = mapSkydropxStatusToShipmentStatus(
      rawData.current_status,
      shipment.skydropxWorkflowStatus,
    );
  }
  return ingestPolledTrackingEvents(
    shipment,
    extractTrackingEventsList(rawData),
  );
}

export async function executeSyncShipmentTracking(
  deps: LogisticsDeps,
  shipmentIdOrCode: string,
  enforcedBranchId?: string | null,
): Promise<Record<string, unknown>> {
  const shipment = await findShipmentByIdOrCode(
    deps.shipmentModel,
    shipmentIdOrCode,
  );
  if (!shipment) {
    throw new NotFoundException("Envío no encontrado.");
  }
  if (enforcedBranchId && shipment.branchId !== enforcedBranchId) {
    throw new ForbiddenException(
      "Solo puedes sincronizar envíos de tu sucursal asignada.",
    );
  }

  const previousStatus = shipment.status;
  if (deps.httpClient.isConfigured() && shipment.skydropxShipmentId) {
    const shipRes = await deps.httpClient.getShipment(
      shipment.skydropxShipmentId,
    );
    if (shipRes.ok) {
      applySkydropxShipmentSnapshot(shipment, shipRes.data);
    }
  }

  const { latestLocation, latestDescription } =
    await pollCarrierTrackingForShipment(deps, shipment);

  if (shipment.status === ShipmentStatus.DELIVERED && !shipment.deliveredAt) {
    shipment.deliveredAt = new Date();
  }
  shipment.lastTrackingSyncAt = new Date();
  await shipment.save();
  await syncLinkedShopOrderFromShipment(deps.orderModel, shipment);
  await notifyIfShipmentStatusChanged(
    deps,
    shipment,
    previousStatus,
    latestLocation,
    latestDescription,
  );

  return formatStaffShipmentView(shipment, false);
}

export async function executeSweepActiveShipments(
  deps: LogisticsDeps,
): Promise<{ checked: number; updated: number }> {
  const config = await deps.skydropxConfig.getOrCreateConfig();
  if (!config.enabled || !deps.httpClient.isConfigured()) {
    return { checked: 0, updated: 0 };
  }

  const now = Date.now();
  const staleCutoff = new Date(now - TRACKING_SWEEP_STALE_MS);
  const creatingCutoff = new Date(now - LABEL_CREATING_POLL_MS);

  const candidates = await deps.shipmentModel
    .find({
      skydropxShipmentId: { $ne: null },
      $or: [
        {
          status: ShipmentStatus.LABEL_CREATING,
          $or: [
            { lastTrackingSyncAt: null },
            { lastTrackingSyncAt: { $lte: creatingCutoff } },
          ],
        },
        {
          status: {
            $in: [
              ShipmentStatus.LABEL_READY,
              ShipmentStatus.PICKUP_SCHEDULED,
              ShipmentStatus.PICKED_UP,
              ShipmentStatus.IN_TRANSIT,
              ShipmentStatus.OUT_FOR_DELIVERY,
              ShipmentStatus.EXCEPTION,
            ],
          },
          $or: [
            { lastTrackingSyncAt: null },
            { lastTrackingSyncAt: { $lte: staleCutoff } },
          ],
        },
      ],
    })
    .sort({ lastTrackingSyncAt: 1 })
    .limit(20)
    .lean();

  let updated = 0;
  for (const item of candidates) {
    const before = item.status;
    try {
      const res = await executeSyncShipmentTracking(deps, String(item._id));
      if (res.status !== before) {
        updated += 1;
      }
    } catch (err: unknown) {
      deps.logger.warn(
        `Tracking sweep failed for ${sanitizeForLog(item.shipmentCode)}: ${sanitizeForLog(err instanceof Error ? err.message : String(err))}`,
      );
    }
  }

  return { checked: candidates.length, updated };
}
