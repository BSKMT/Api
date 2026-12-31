import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from "@nestjs/common";
import { encryptSensitiveField } from "../common/crypto/field-encryption.helper";
import {
  OrderFulfillmentType,
  OrderStatus,
} from "../shop/schemas/order.schema";
import {
  buildRecipientSummary,
  computeParcelFromProducts,
  generateShipmentCode,
  resolveOriginAddressForBranch,
} from "./logistics-parcel.helpers";
import {
  findShipmentByIdOrCode,
  loadOrderProductPairs,
  resolveOrderDestinationAddress,
  resolveOriginBranch,
} from "./logistics-address.helpers";
import { applySkydropxShipmentSnapshot } from "./logistics-shipment-state.helpers";
import { formatStaffShipmentView } from "./logistics-views.helpers";
import { executePurchaseLabelForShipmentDocument } from "./logistics-label-purchase.helpers";
import type { LogisticsDeps } from "./logistics-context.types";
import {
  ShipmentSourceType,
  ShipmentStatus,
  type SkydropxAuditContext,
  type StructuredShippingAddress,
} from "./skydropx.types";
import type { PurchaseOrderLabelDto } from "./dto/logistics.dto";

export { executeCreateManualShipment } from "./logistics-manual-shipment.helpers";

export async function executePurchaseLabelForOrder(
  deps: LogisticsDeps,
  orderNumber: string,
  dto: PurchaseOrderLabelDto,
  actorId: string,
  enforcedBranchId: string | null,
  auditCtx: SkydropxAuditContext,
): Promise<Record<string, unknown>> {
  if (!dto.confirmPurchase) {
    throw new BadRequestException(
      "Debes confirmar explícitamente la compra de la guía (confirmPurchase: true) antes de debitar saldo en Skydropx.",
    );
  }

  const order = await deps.orderModel.findOne({
    orderNumber: orderNumber.trim(),
  });
  if (!order) {
    throw new NotFoundException("Pedido no encontrado.");
  }
  if (enforcedBranchId && order.branchId !== enforcedBranchId) {
    throw new ForbiddenException(
      "Solo puedes generar guías para pedidos de tu sucursal asignada.",
    );
  }
  if (order.fulfillmentType === OrderFulfillmentType.PICKUP) {
    throw new BadRequestException(
      "Este pedido es para recogida presencial en sucursal; no requiere guía de envío.",
    );
  }
  if (
    order.status !== OrderStatus.PAID &&
    order.status !== OrderStatus.SHIPPED
  ) {
    throw new BadRequestException(
      `Solo se pueden generar guías para pedidos en estado PAID (estado actual: ${order.status}).`,
    );
  }

  let shipment = await deps.shipmentModel.findOne({
    orderNumber: order.orderNumber,
    status: { $ne: ShipmentStatus.CANCELLED },
  });

  const config = await deps.skydropxConfig.assertOperational();
  const branch = await resolveOriginBranch(
    deps.branchModel,
    enforcedBranchId ?? dto.branchId ?? order.branchId,
    config.defaultOriginBranchId,
  );
  const { snapshot: originSnapshot } = resolveOriginAddressForBranch(
    branch,
    config,
  );

  if (!shipment) {
    const dest =
      (dto.destination
        ? {
            ...dto.destination,
            countryCode: (dto.destination.countryCode || "CO").toUpperCase(),
          }
        : await resolveOrderDestinationAddress(deps.usersService, order)) ??
      null;
    if (!dest) {
      throw new BadRequestException(
        "Falta la dirección estructurada de destino (calle, ciudad, departamento, código postal, teléfono, correo y referencia).",
      );
    }

    const pairs = await loadOrderProductPairs(deps.productModel, order);
    const { parcel } = computeParcelFromProducts(
      pairs,
      config,
      order.itemsSubtotal ?? order.total,
    );

    shipment = await deps.shipmentModel.create({
      shipmentCode: generateShipmentCode(),
      sourceType: ShipmentSourceType.SHOP_ORDER,
      orderNumber: order.orderNumber,
      orderId: String(order._id),
      relatedReference: order.orderNumber,
      userId: order.userId,
      branchId: originSnapshot.branchId,
      branchCode: originSnapshot.branchCode,
      branchName: originSnapshot.branchName,
      skydropxQuotationId: dto.quotationId ?? order.shippingQuoteId ?? null,
      skydropxRateId: dto.rateId,
      currency: "COP",
      quotedPrice: order.shippingCost ?? 0,
      status: ShipmentStatus.ORDER_SYNCED,
      recipientSummary: buildRecipientSummary(dest),
      recipientPiiEncrypted: encryptSensitiveField(dest) ?? null,
      originSnapshot,
      parcel,
      createdBy: actorId,
    });
  } else if (dto.destination) {
    const cleanDest: StructuredShippingAddress = {
      ...dto.destination,
      countryCode: (dto.destination.countryCode || "CO").toUpperCase(),
    };
    shipment.recipientSummary = buildRecipientSummary(cleanDest);
    shipment.recipientPiiEncrypted = encryptSensitiveField(cleanDest) ?? null;
    await shipment.save();
  }

  return executePurchaseLabelForShipmentDocument(
    deps,
    shipment,
    dto,
    actorId,
    auditCtx,
  );
}

export async function executeGetLabelPdfBuffer(
  deps: LogisticsDeps,
  shipmentIdOrCode: string,
  enforcedBranchId: string | null,
): Promise<{ buffer: Buffer; filename: string }> {
  const shipment = await findShipmentByIdOrCode(
    deps.shipmentModel,
    shipmentIdOrCode,
  );
  if (!shipment) throw new NotFoundException("Envío no encontrado.");
  if (enforcedBranchId && shipment.branchId !== enforcedBranchId) {
    throw new ForbiddenException("Envío fuera de tu sucursal asignada.");
  }

  // If label is still generating, try a live refresh once
  if (
    !shipment.labelUrl &&
    shipment.skydropxShipmentId &&
    deps.httpClient.isConfigured()
  ) {
    const fresh = await deps.httpClient.getShipment(
      shipment.skydropxShipmentId,
    );
    if (fresh.ok) {
      applySkydropxShipmentSnapshot(shipment, fresh.data);
      await shipment.save();
    }
  }

  if (!shipment.labelUrl) {
    throw new NotFoundException(
      "La etiqueta PDF todavía no está disponible en Skydropx. Intenta actualizar el estado en unos segundos.",
    );
  }

  const dl = await deps.httpClient.downloadLabelPdf(shipment.labelUrl);
  if (!dl.ok) {
    throw new BadRequestException(dl.message);
  }

  const safeFileRef = (
    shipment.trackingNumber || shipment.shipmentCode
  ).replace(/[^A-Za-z0-9_-]/g, "");
  return {
    buffer: dl.buffer,
    filename: `guia-bskmt-${safeFileRef}.pdf`,
  };
}

export async function executeAddInternalNote(
  deps: LogisticsDeps,
  shipmentIdOrCode: string,
  note: string,
  authorId: string,
  authorName: string,
  enforcedBranchId: string | null,
): Promise<Record<string, unknown>> {
  const shipment = await findShipmentByIdOrCode(
    deps.shipmentModel,
    shipmentIdOrCode,
  );
  if (!shipment) throw new NotFoundException("Envío no encontrado.");
  if (enforcedBranchId && shipment.branchId !== enforcedBranchId) {
    throw new ForbiddenException("Envío fuera de tu sucursal asignada.");
  }
  shipment.internalNotes.push({
    note: note.trim().slice(0, 1000),
    authorId,
    authorName: authorName.slice(0, 80),
    createdAt: new Date(),
  });
  await shipment.save();
  return formatStaffShipmentView(shipment, true);
}
