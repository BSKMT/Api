import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from "@nestjs/common";
import { AuditSeverity } from "../common/audit/security-audit.service";
import { findShipmentByIdOrCode } from "./logistics-address.helpers";
import {
  appendUniqueTrackingEvent,
  syncLinkedShopOrderFromShipment,
} from "./logistics-shipment-state.helpers";
import { formatStaffShipmentView } from "./logistics-views.helpers";
import { dispatchRealtimeShipmentNotification } from "./skydropx-notifications.helper";
import {
  buildNotificationDeps,
  type LogisticsDeps,
} from "./logistics-context.types";
import { ShipmentStatus, type SkydropxAuditContext } from "./skydropx.types";
import type { CancelShipmentDto, SchedulePickupDto } from "./dto/logistics.dto";

export async function executeGetPickupCoverage(
  deps: LogisticsDeps,
  shipmentIdOrCode: string,
  enforcedBranchId: string | null,
): Promise<Record<string, unknown>> {
  await deps.skydropxConfig.assertOperational();
  const shipment = await findShipmentByIdOrCode(
    deps.shipmentModel,
    shipmentIdOrCode,
  );
  if (!shipment) throw new NotFoundException("Envío no encontrado.");
  if (enforcedBranchId && shipment.branchId !== enforcedBranchId) {
    throw new ForbiddenException("Envío fuera de tu sucursal asignada.");
  }
  if (!shipment.skydropxShipmentId) {
    throw new BadRequestException(
      "El envío todavía no tiene una guía Skydropx emitida.",
    );
  }

  const res = await deps.httpClient.getPickupCoverage(
    shipment.skydropxShipmentId,
  );
  if (!res.ok) {
    throw new BadRequestException(res.message);
  }
  return {
    shipmentCode: shipment.shipmentCode,
    skydropxShipmentId: shipment.skydropxShipmentId,
    coverage: res.data,
  };
}

export async function executeSchedulePickup(
  deps: LogisticsDeps,
  shipmentIdOrCode: string,
  dto: SchedulePickupDto,
  actorId: string,
  enforcedBranchId: string | null,
  auditCtx: SkydropxAuditContext,
): Promise<Record<string, unknown>> {
  if (!dto.confirmSchedule) {
    throw new BadRequestException(
      "Debes confirmar explícitamente la programación de recolección (confirmSchedule: true).",
    );
  }
  await deps.skydropxConfig.assertOperational();
  const shipment = await findShipmentByIdOrCode(
    deps.shipmentModel,
    shipmentIdOrCode,
  );
  if (!shipment) throw new NotFoundException("Envío no encontrado.");
  if (enforcedBranchId && shipment.branchId !== enforcedBranchId) {
    throw new ForbiddenException("Envío fuera de tu sucursal asignada.");
  }
  if (!shipment.skydropxShipmentId) {
    throw new BadRequestException(
      "El envío no tiene una guía Skydropx emitida para programar recolección.",
    );
  }

  const res = await deps.httpClient.schedulePickup({
    reference_shipment_id: shipment.skydropxShipmentId,
    scheduled_from: dto.scheduledFrom,
    scheduled_to: dto.scheduledTo,
    packages: dto.packages ?? 1,
    total_weight: dto.totalWeight ?? shipment.parcel?.weightKg ?? 1,
    include_manifest: Boolean(dto.includeManifest),
  });
  if (!res.ok) {
    throw new BadRequestException(res.message);
  }

  const pickupData = (res.data?.data ?? res.data) as Record<string, unknown>;
  shipment.skydropxPickupId =
    typeof pickupData?.id === "string"
      ? pickupData.id
      : shipment.skydropxPickupId;
  shipment.pickupScheduledFrom = new Date(dto.scheduledFrom);
  shipment.pickupScheduledTo = new Date(dto.scheduledTo);
  shipment.pickupStatus = "scheduled";
  if (shipment.status === ShipmentStatus.LABEL_READY) {
    shipment.status = ShipmentStatus.PICKUP_SCHEDULED;
  }
  shipment.updatedBy = actorId;
  appendUniqueTrackingEvent(shipment, {
    eventId: `pickup:${shipment.skydropxPickupId ?? Date.now()}`,
    status: shipment.status,
    rawStatus: "pickup_scheduled",
    description: `Recolección programada con ${shipment.carrierDisplayName || "transportadora"}.`,
    location: shipment.originSnapshot?.city ?? null,
    occurredAt: new Date(),
    source: "staff_manual",
  });
  await shipment.save();

  await deps.securityAudit.recordEvent({
    requestId: auditCtx.requestId,
    eventType: "SKYDROPX_PICKUP_SCHEDULED",
    severity: AuditSeverity.INFO,
    clientIp: auditCtx.clientIp,
    method: auditCtx.method,
    path: auditCtx.path,
    statusCode: 200,
    userId: actorId,
    userAgent: auditCtx.userAgent,
    details: {
      shipmentCode: shipment.shipmentCode,
      pickupId: shipment.skydropxPickupId,
    },
  });

  return formatStaffShipmentView(shipment, true);
}

export async function executeCancelShipment(
  deps: LogisticsDeps,
  shipmentIdOrCode: string,
  dto: CancelShipmentDto,
  actorId: string,
  enforcedBranchId: string | null,
  auditCtx: SkydropxAuditContext,
): Promise<Record<string, unknown>> {
  if (!dto.confirmCancel) {
    throw new BadRequestException(
      "Debes confirmar explícitamente la cancelación de la guía (confirmCancel: true).",
    );
  }
  await deps.skydropxConfig.assertOperational();
  const shipment = await findShipmentByIdOrCode(
    deps.shipmentModel,
    shipmentIdOrCode,
  );
  if (!shipment) throw new NotFoundException("Envío no encontrado.");
  if (enforcedBranchId && shipment.branchId !== enforcedBranchId) {
    throw new ForbiddenException("Envío fuera de tu sucursal asignada.");
  }
  if (shipment.status === ShipmentStatus.CANCELLED) {
    return formatStaffShipmentView(shipment, true);
  }
  if (
    shipment.status === ShipmentStatus.DELIVERED ||
    shipment.status === ShipmentStatus.IN_TRANSIT ||
    shipment.status === ShipmentStatus.OUT_FOR_DELIVERY
  ) {
    throw new BadRequestException(
      `No es posible cancelar una guía en estado ${shipment.status}.`,
    );
  }

  if (shipment.skydropxShipmentId) {
    const cancelRes = await deps.httpClient.cancelShipment(
      shipment.skydropxShipmentId,
      dto.reason.trim(),
      `bskmt-cancel-${shipment.shipmentCode}`,
    );
    if (!cancelRes.ok) {
      throw new BadRequestException(cancelRes.message);
    }
  }

  shipment.status = ShipmentStatus.CANCELLED;
  shipment.cancelledAt = new Date();
  shipment.cancellationReason = dto.reason.trim();
  shipment.updatedBy = actorId;
  appendUniqueTrackingEvent(shipment, {
    eventId: `cancel:${shipment.shipmentCode}:${Date.now()}`,
    status: ShipmentStatus.CANCELLED,
    rawStatus: "cancelled",
    description: `Guía cancelada por logística: ${dto.reason.trim()}`,
    location: shipment.originSnapshot?.city ?? null,
    occurredAt: new Date(),
    source: "staff_manual",
  });
  await shipment.save();
  await syncLinkedShopOrderFromShipment(deps.orderModel, shipment);

  await deps.securityAudit.recordEvent({
    requestId: auditCtx.requestId,
    eventType: "SKYDROPX_SHIPMENT_CANCELLED",
    severity: AuditSeverity.WARN,
    clientIp: auditCtx.clientIp,
    method: auditCtx.method,
    path: auditCtx.path,
    statusCode: 200,
    userId: actorId,
    userAgent: auditCtx.userAgent,
    details: {
      shipmentCode: shipment.shipmentCode,
      orderNumber: shipment.orderNumber,
      skydropxShipmentId: shipment.skydropxShipmentId,
    },
  });

  if (shipment.userId) {
    await dispatchRealtimeShipmentNotification(buildNotificationDeps(deps), {
      userId: shipment.userId,
      shipmentCode: shipment.shipmentCode,
      orderNumber: shipment.orderNumber,
      status: ShipmentStatus.CANCELLED,
      carrierDisplayName: shipment.carrierDisplayName,
      trackingNumber: shipment.trackingNumber,
    });
  }

  return formatStaffShipmentView(shipment, true);
}
