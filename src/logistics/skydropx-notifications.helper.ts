import { Logger } from "@nestjs/common";
import { NotificationsService } from "../notifications/notifications.service";
import {
  NotificationPriority,
  NotificationType,
} from "../notifications/schemas/notification.schema";
import { BirdRealtimeService } from "../bird/bird-realtime.service";
import { BirdEmailService } from "../bird/bird-email.service";
import { UsersService } from "../users/users.service";
import { sanitizeForLog } from "../common/utils/log-redact.util";
import { ShipmentStatus } from "./skydropx.types";

export interface ShipmentNotificationInput {
  userId: string;
  shipmentCode: string;
  orderNumber?: string | null;
  status: ShipmentStatus;
  carrierDisplayName?: string | null;
  trackingNumber?: string | null;
  trackingUrl?: string | null;
  location?: string | null;
  description?: string | null;
  estimatedDeliveryAt?: Date | null;
}

interface NotificationCopy {
  type: NotificationType;
  title: string;
  message: string;
  priority: NotificationPriority;
  sendRichEmail: boolean;
}

export function buildShipmentNotificationCopy(
  input: ShipmentNotificationInput,
): NotificationCopy | null {
  const refLabel = input.orderNumber
    ? `tu pedido ${input.orderNumber}`
    : `tu envío ${input.shipmentCode}`;
  const carrierSuffix = input.carrierDisplayName
    ? ` con ${input.carrierDisplayName}`
    : "";
  const guideSuffix = input.trackingNumber
    ? ` (Guía: ${input.trackingNumber})`
    : "";
  const locationSuffix = input.location
    ? ` · Ubicación: ${input.location}`
    : "";

  switch (input.status) {
    case ShipmentStatus.ORDER_SYNCED:
      return {
        type: NotificationType.ORDER_PAID,
        title: "Pedido confirmado — preparando tu envío",
        message: `Confirmamos el pago de ${refLabel}. Nuestro equipo logístico ya está alistando tu paquete para despacho.`,
        priority: NotificationPriority.MEDIUM,
        sendRichEmail: false,
      };
    case ShipmentStatus.LABEL_READY:
    case ShipmentStatus.PICKUP_SCHEDULED:
      return {
        type: NotificationType.SHIPMENT_CREATED,
        title: "¡Tu guía de envío ya está lista!",
        message: `Generamos la guía de ${refLabel}${carrierSuffix}${guideSuffix}. Podrás seguir cada movimiento en tiempo real desde tu panel o la app BSKMT.`,
        priority: NotificationPriority.HIGH,
        sendRichEmail: true,
      };
    case ShipmentStatus.PICKED_UP:
      return {
        type: NotificationType.SHIPMENT_IN_TRANSIT,
        title: "Tu paquete fue recolectado por la transportadora",
        message: `${input.carrierDisplayName || "La transportadora"} recolectó ${refLabel}${guideSuffix}${locationSuffix}.`,
        priority: NotificationPriority.MEDIUM,
        sendRichEmail: false,
      };
    case ShipmentStatus.IN_TRANSIT:
      return {
        type: NotificationType.SHIPMENT_IN_TRANSIT,
        title: "Tu envío está en tránsito",
        message: `${refLabel} avanza en camino${carrierSuffix}${guideSuffix}${locationSuffix}.`,
        priority: NotificationPriority.MEDIUM,
        sendRichEmail: false,
      };
    case ShipmentStatus.OUT_FOR_DELIVERY:
      return {
        type: NotificationType.SHIPMENT_OUT_FOR_DELIVERY,
        title: "¡Tu paquete salió a reparto hoy!",
        message: `${refLabel} está en ruta de entrega final${carrierSuffix}${guideSuffix}${locationSuffix}. Mantente atento para recibirlo.`,
        priority: NotificationPriority.HIGH,
        sendRichEmail: true,
      };
    case ShipmentStatus.DELIVERED:
      return {
        type: NotificationType.SHIPMENT_DELIVERED,
        title: "¡Tu pedido fue entregado!",
        message: `Confirmamos la entrega exitosa de ${refLabel}${carrierSuffix}${guideSuffix}. ¡Disfruta tu equipo BSK Motorcycle Team!`,
        priority: NotificationPriority.HIGH,
        sendRichEmail: true,
      };
    case ShipmentStatus.EXCEPTION:
      return {
        type: NotificationType.SHIPMENT_EXCEPTION,
        title: "Novedad en tu envío — requiere atención",
        message: `La transportadora reportó una novedad en ${refLabel}${guideSuffix}: ${input.description || "revisa el estado o contáctanos por soporte"}${locationSuffix}.`,
        priority: NotificationPriority.HIGH,
        sendRichEmail: true,
      };
    case ShipmentStatus.CANCELLED:
    case ShipmentStatus.RETURNED:
      return {
        type: NotificationType.SHIPMENT_CANCELLED,
        title: "Actualización sobre tu envío",
        message: `El envío de ${refLabel}${guideSuffix} cambió a estado ${input.status === ShipmentStatus.RETURNED ? "Devuelto al remitente" : "Cancelado"}. Nuestro equipo se pondrá en contacto contigo.`,
        priority: NotificationPriority.HIGH,
        sendRichEmail: false,
      };
    default:
      return null;
  }
}

interface RealtimeShipmentDeps {
  notificationsService?: NotificationsService;
  realtimeService?: BirdRealtimeService;
  emailService?: BirdEmailService;
  usersService?: UsersService;
  panelUrl: string;
  logger: Logger;
}

async function publishMemberRealtimeAndEmail(
  deps: RealtimeShipmentDeps,
  input: ShipmentNotificationInput,
  copy: NotificationCopy,
): Promise<void> {
  if (!deps.realtimeService?.isRealtimeConfigured() || !deps.usersService) {
    return;
  }
  const user = await deps.usersService.findById(
    input.userId,
    "betterAuthId email emailVerified profile.datos-personales.primerNombre",
  );
  if (user?.betterAuthId) {
    await deps.realtimeService.publishToMember(
      user.betterAuthId,
      "shipment.updated",
      {
        shipmentCode: input.shipmentCode,
        orderNumber: input.orderNumber ?? null,
        status: input.status,
        carrierDisplayName: input.carrierDisplayName ?? null,
        trackingNumber: input.trackingNumber ?? null,
        location: input.location ?? null,
        description: input.description ?? copy.message,
        updatedAt: new Date().toISOString(),
      },
    );
  }

  if (
    !copy.sendRichEmail ||
    !deps.emailService ||
    !user?.email ||
    user.emailVerified === false
  ) {
    return;
  }

  const personal = (
    user as unknown as {
      profile?: { "datos-personales"?: { primerNombre?: string } };
    }
  ).profile?.["datos-personales"];
  await deps.emailService.sendShipmentUpdateEmail({
    to: user.email,
    recipientName: personal?.primerNombre?.trim() || "Piloto BSK",
    shipmentCode: input.shipmentCode,
    orderNumber: input.orderNumber ?? null,
    status: input.status,
    headline: copy.title,
    summary: copy.message,
    carrierDisplayName: input.carrierDisplayName ?? null,
    trackingNumber: input.trackingNumber ?? null,
    trackingUrl: input.trackingUrl ?? null,
    location: input.location ?? null,
    panelUrl: deps.panelUrl,
  });
}

async function broadcastStaffLogisticsEvent(
  deps: RealtimeShipmentDeps,
  input: ShipmentNotificationInput,
): Promise<void> {
  if (!deps.realtimeService?.isRealtimeConfigured()) return;
  try {
    await deps.realtimeService.publishToChannel(
      "private-admin-logistics",
      "logistics.shipment_updated",
      {
        shipmentCode: input.shipmentCode,
        orderNumber: input.orderNumber ?? null,
        status: input.status,
        carrierDisplayName: input.carrierDisplayName ?? null,
        trackingNumber: input.trackingNumber ?? null,
        updatedAt: new Date().toISOString(),
      },
    );
  } catch {
    // Best-effort broadcast
  }
}

export async function dispatchRealtimeShipmentNotification(
  deps: RealtimeShipmentDeps,
  input: ShipmentNotificationInput,
): Promise<void> {
  const copy = buildShipmentNotificationCopy(input);
  if (!copy || !input.userId) return;

  const trackTarget = input.orderNumber || input.shipmentCode;
  const metadata: Record<string, unknown> = {
    shipmentCode: input.shipmentCode,
    orderNumber: input.orderNumber ?? null,
    status: input.status,
    carrierDisplayName: input.carrierDisplayName ?? null,
    trackingNumber: input.trackingNumber ?? null,
    trackingUrl: input.trackingUrl ?? null,
    location: input.location ?? null,
    link: `/tienda-bsk?tab=orders&track=${encodeURIComponent(trackTarget)}`,
  };

  try {
    if (deps.notificationsService) {
      await deps.notificationsService.create({
        userId: input.userId,
        type: copy.type,
        title: copy.title,
        message: copy.message,
        priority: copy.priority,
        metadata,
        relatedReference: `shipment:${input.shipmentCode}:${input.status}`,
        notifyCategory: "Tienda BSK",
      });
    }
  } catch (err: unknown) {
    deps.logger.warn(
      `Failed creating shipment notification (${input.shipmentCode}): ${sanitizeForLog(err instanceof Error ? err.message : String(err))}`,
    );
  }

  try {
    await publishMemberRealtimeAndEmail(deps, input, copy);
  } catch (err: unknown) {
    deps.logger.warn(
      `Failed realtime/email shipment push (${input.shipmentCode}): ${sanitizeForLog(err instanceof Error ? err.message : String(err))}`,
    );
  }

  await broadcastStaffLogisticsEvent(deps, input);
}
