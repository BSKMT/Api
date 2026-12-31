import { encryptSensitiveField } from "../common/crypto/field-encryption.helper";
import { sanitizeForLog } from "../common/utils/log-redact.util";
import {
  OrderFulfillmentType,
  OrderStatus,
  type OrderDocument,
} from "../shop/schemas/order.schema";
import {
  buildRecipientSummary,
  buildSkydropxAddressPayload,
  computeParcelFromProducts,
  generateShipmentCode,
  resolveOriginAddressForBranch,
} from "./logistics-parcel.helpers";
import {
  loadOrderProductPairs,
  resolveOrderDestinationAddress,
  resolveOriginBranch,
} from "./logistics-address.helpers";
import { dispatchRealtimeShipmentNotification } from "./skydropx-notifications.helper";
import { executePurchaseLabelForShipmentDocument } from "./logistics-label-purchase.helpers";
import {
  buildNotificationDeps,
  type LogisticsDeps,
} from "./logistics-context.types";
import { ShipmentSourceType, ShipmentStatus } from "./skydropx.types";

export async function executeOnShopOrderPaid(
  deps: LogisticsDeps,
  order: OrderDocument,
): Promise<void> {
  try {
    const isPickup =
      (order.fulfillmentType ?? OrderFulfillmentType.SHIPPING) ===
      OrderFulfillmentType.PICKUP;

    if (isPickup) {
      await dispatchRealtimeShipmentNotification(buildNotificationDeps(deps), {
        userId: order.userId,
        shipmentCode: order.orderNumber,
        orderNumber: order.orderNumber,
        status: ShipmentStatus.ORDER_SYNCED,
      });
      return;
    }

    const existing = await deps.shipmentModel.findOne({
      orderNumber: order.orderNumber,
    });
    if (existing) {
      return;
    }

    const config = await deps.skydropxConfig.getOrCreateConfig();
    const branch = await resolveOriginBranch(
      deps.branchModel,
      order.branchId,
      config.defaultOriginBranchId,
    );
    const { address: originAddr, snapshot: originSnapshot } =
      resolveOriginAddressForBranch(branch, config);

    const dest = await resolveOrderDestinationAddress(deps.usersService, order);
    const pairs = await loadOrderProductPairs(deps.productModel, order);
    const { parcel } = computeParcelFromProducts(
      pairs,
      config,
      order.itemsSubtotal ?? order.total,
    );

    const shipmentCode = generateShipmentCode();
    const now = new Date();
    const shipment = await deps.shipmentModel.create({
      shipmentCode,
      sourceType: ShipmentSourceType.SHOP_ORDER,
      orderNumber: order.orderNumber,
      orderId: String(order._id),
      relatedReference: order.orderNumber,
      userId: order.userId,
      branchId: originSnapshot.branchId,
      branchCode: originSnapshot.branchCode,
      branchName: originSnapshot.branchName,
      skydropxQuotationId: order.shippingQuoteId ?? null,
      skydropxRateId: order.shippingRateId ?? null,
      carrierName: order.carrierName ?? null,
      carrierDisplayName: order.carrierName ?? null,
      serviceName: order.carrierServiceName ?? null,
      currency: "COP",
      quotedPrice: order.shippingCost ?? 0,
      estimatedDays: order.estimatedDeliveryDays ?? null,
      status: ShipmentStatus.ORDER_SYNCED,
      recipientSummary: dest ? buildRecipientSummary(dest) : null,
      recipientPiiEncrypted: dest
        ? (encryptSensitiveField(dest) ?? null)
        : null,
      originSnapshot,
      parcel,
      trackingEvents: [
        {
          eventId: `order-paid:${order.orderNumber}`,
          status: ShipmentStatus.ORDER_SYNCED,
          rawStatus: "paid",
          description:
            "Pago confirmado. Pedido ingresado a la cola logística centralizada de BSK Motorcycle Team.",
          location: originSnapshot.city,
          occurredAt: now,
          source: "system",
        },
      ],
      lastNotifiedStatus: ShipmentStatus.ORDER_SYNCED,
      createdBy: "system:bold-payment",
    });

    await deps.orderModel.updateOne(
      { _id: order._id },
      {
        $set: {
          shipmentId: String(shipment._id),
          shipmentStatus: ShipmentStatus.ORDER_SYNCED,
        },
      },
    );

    // Sync paid order to Skydropx central orders hub if enabled
    if (
      config.enabled &&
      config.autoCreateOrderInSkydropx &&
      deps.httpClient.isConfigured() &&
      dest
    ) {
      const orderSyncRes = await deps.httpClient.createOrder(
        {
          reference_number: order.orderNumber,
          payment_status: "paid",
          platform: "BSKMT",
          shipper_address: buildSkydropxAddressPayload(originAddr, true),
          recipient_address: buildSkydropxAddressPayload(dest, false),
          parcels: [
            {
              weight: parcel.weightKg,
              length: parcel.lengthCm,
              width: parcel.widthCm,
              height: parcel.heightCm,
              mass_unit: "kg",
              dimension_unit: "cm",
              declared_amount: parcel.declaredAmount,
              package_type: parcel.packageType,
              consignment_note: parcel.consignmentNote,
              quantity: 1,
            },
          ],
          shipping: {
            price: order.shippingCost ?? 0,
            service:
              order.carrierServiceName || order.carrierName || "Standard",
          },
        },
        `bskmt-order-${order.orderNumber}`,
      );
      if (orderSyncRes.ok && orderSyncRes.data?.data?.id) {
        shipment.skydropxOrderId = String(orderSyncRes.data.data.id);
        await shipment.save();
      }
    }

    // Notify user in real time that order is confirmed & preparing
    if (config.notifyCustomerOnTrackingChange) {
      await dispatchRealtimeShipmentNotification(buildNotificationDeps(deps), {
        userId: order.userId,
        shipmentCode: shipment.shipmentCode,
        orderNumber: order.orderNumber,
        status: ShipmentStatus.ORDER_SYNCED,
        carrierDisplayName: shipment.carrierDisplayName,
      });
    }

    // Optional SuperAdmin opt-in: auto-purchase pre-quoted label immediately on PAID
    if (
      config.enabled &&
      config.autoGenerateLabelOnPaid &&
      order.shippingRateId &&
      dest
    ) {
      await executePurchaseLabelForShipmentDocument(
        deps,
        shipment,
        {
          rateId: order.shippingRateId,
          quotationId: order.shippingQuoteId ?? undefined,
          confirmPurchase: true,
          printingFormat: config.preferredPrintingFormat,
        },
        "system:auto-fulfill",
        {
          requestId: `auto-${order.orderNumber}`,
          clientIp: "system",
          path: "/api/payments/webhook",
          method: "POST",
        },
      ).catch((err: unknown) => {
        deps.logger.warn(
          `Auto label generation deferred for ${sanitizeForLog(order.orderNumber)}: ${sanitizeForLog(err instanceof Error ? err.message : String(err))}`,
        );
      });
    }
  } catch (err: unknown) {
    deps.logger.warn(
      `onShopOrderPaid non-fatal logistics hook error for ${sanitizeForLog(order.orderNumber)}: ${sanitizeForLog(err instanceof Error ? err.message : String(err))}`,
    );
  }
}

/**
 * Emits a real-time notification when staff manually updates order status/dispatch/pickup
 * (e.g., via GestionTiendaController or AdminShopService), keeping members informed in real time.
 */
export async function executeNotifyManualOrderTransition(
  deps: LogisticsDeps,
  params: {
    userId: string;
    orderNumber: string;
    status: OrderStatus;
    trackingNumber?: string | null;
    isPickup?: boolean;
  },
): Promise<void> {
  let mapped: ShipmentStatus | null = null;
  if (params.status === OrderStatus.SHIPPED) {
    mapped = ShipmentStatus.LABEL_READY;
  } else if (params.status === OrderStatus.DELIVERED) {
    mapped = ShipmentStatus.DELIVERED;
  } else if (params.status === OrderStatus.CANCELLED) {
    mapped = ShipmentStatus.CANCELLED;
  }
  if (!mapped) return;

  // Also update linked shipment if one exists
  await deps.shipmentModel
    .updateOne(
      { orderNumber: params.orderNumber },
      {
        $set: {
          status: mapped,
          ...(params.trackingNumber
            ? { trackingNumber: params.trackingNumber }
            : {}),
          ...(mapped === ShipmentStatus.DELIVERED
            ? { deliveredAt: new Date() }
            : {}),
        },
      },
    )
    .catch(() => {});

  await dispatchRealtimeShipmentNotification(buildNotificationDeps(deps), {
    userId: params.userId,
    shipmentCode: params.orderNumber,
    orderNumber: params.orderNumber,
    status: mapped,
    carrierDisplayName: params.isPickup ? "Recogida en Sede BSKMT" : null,
    trackingNumber: params.trackingNumber ?? null,
  });
}
