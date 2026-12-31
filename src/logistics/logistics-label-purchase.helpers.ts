import { BadRequestException, ConflictException } from "@nestjs/common";
import { decryptSensitiveField } from "../common/crypto/field-encryption.helper";
import { AuditSeverity } from "../common/audit/security-audit.service";
import type { ShipmentDocument } from "./schemas/shipment.schema";
import {
  buildSkydropxAddressPayload,
  resolveOriginAddressForBranch,
} from "./logistics-parcel.helpers";
import { resolveOriginBranch } from "./logistics-address.helpers";
import {
  appendUniqueTrackingEvent,
  applySkydropxShipmentSnapshot,
  syncLinkedShopOrderFromShipment,
} from "./logistics-shipment-state.helpers";
import { formatStaffShipmentView } from "./logistics-views.helpers";
import { dispatchRealtimeShipmentNotification } from "./skydropx-notifications.helper";
import {
  buildNotificationDeps,
  type LogisticsDeps,
} from "./logistics-context.types";
import {
  ShipmentStatus,
  type QuotedRateView,
  type SkydropxAuditContext,
  type StructuredShippingAddress,
} from "./skydropx.types";
import type { PurchaseOrderLabelDto } from "./dto/logistics.dto";

export async function executePurchaseLabelForShipmentDocument(
  deps: LogisticsDeps,
  shipment: ShipmentDocument,
  dto: PurchaseOrderLabelDto,
  actorId: string,
  auditCtx: SkydropxAuditContext,
): Promise<Record<string, unknown>> {
  if (
    shipment.skydropxShipmentId &&
    shipment.status !== ShipmentStatus.CANCELLED &&
    shipment.status !== ShipmentStatus.ERROR
  ) {
    throw new ConflictException(
      `Este envío ya posee una guía Skydropx activa (${shipment.skydropxShipmentId}).`,
    );
  }

  const config = await deps.skydropxConfig.assertOperational();
  const branch = await resolveOriginBranch(
    deps.branchModel,
    dto.branchId ?? shipment.branchId,
    config.defaultOriginBranchId,
  );
  const { address: originAddr, snapshot: originSnapshot } =
    resolveOriginAddressForBranch(branch, config);

  const dest = shipment.recipientPiiEncrypted
    ? decryptSensitiveField<StructuredShippingAddress>(
        shipment.recipientPiiEncrypted,
      )
    : null;
  if (!dest?.street1 || !dest.postalCode) {
    throw new BadRequestException(
      "El envío no tiene una dirección de destino completa. Actualiza los datos de entrega antes de emitir la guía.",
    );
  }

  const def = config.defaultParcel;
  const parcel = shipment.parcel ?? {
    weightKg: def.weightKg,
    lengthCm: def.lengthCm,
    widthCm: def.widthCm,
    heightCm: def.heightCm,
    declaredAmount: 100_000,
    packageType: def.packageType,
    consignmentNote: def.consignmentNote,
    packageContent: def.packageContent,
    itemsCount: 1,
  };

  const packageType =
    dto.packageType || parcel.packageType || def.packageType || "4G";
  const consignmentNote =
    dto.consignmentNote ||
    parcel.consignmentNote ||
    def.consignmentNote ||
    "53101800";
  const packageContent = (
    dto.packageContent ||
    parcel.packageContent ||
    def.packageContent ||
    "Indumentaria BSK Motorcycle Team"
  ).slice(0, 120);
  const printingFormat =
    dto.printingFormat || config.preferredPrintingFormat || "standard";

  // Look up quoted rate metadata if saved in DB
  let matchedRate: QuotedRateView | null = null;
  if (dto.quotationId || shipment.skydropxQuotationId) {
    const q = await deps.quotationModel
      .findOne({
        skydropxQuotationId: dto.quotationId ?? shipment.skydropxQuotationId,
      })
      .lean();
    matchedRate = q?.rates.find((r) => r.rateId === dto.rateId) ?? null;
  }

  if (
    config.requirePickupOnly !== false &&
    matchedRate &&
    !matchedRate.pickup &&
    !matchedRate.pickupAutomatic
  ) {
    throw new BadRequestException(
      "La política de BSKMT solo permite tarifas con recolección en sede. Cotiza nuevamente y elige una transportadora con recolección a domicilio.",
    );
  }

  const payload: Record<string, unknown> = {
    rate_id: dto.rateId,
    address_from: buildSkydropxAddressPayload(originAddr, true),
    address_to: buildSkydropxAddressPayload(dest, false),
    package_type: packageType,
    consignment_note: consignmentNote,
    package_content: packageContent,
    printing_format: printingFormat,
    packages: [
      {
        package_number: 1,
        package_type: packageType,
        consignment_note: consignmentNote,
        package_content: packageContent,
        package_protected: Boolean(dto.protected),
        ...(dto.protected && dto.declaredValue
          ? { declared_value: dto.declaredValue }
          : {}),
      },
    ],
    ...(shipment.skydropxOrderId ? { order_id: shipment.skydropxOrderId } : {}),
    ...(dto.protected
      ? {
          protected: true,
          declared_value: dto.declaredValue ?? parcel.declaredAmount,
        }
      : {}),
  };

  const idempotencyKey = `bskmt-lbl-${shipment.shipmentCode}-${dto.rateId.slice(0, 12)}`;
  const res = await deps.httpClient.createShipment(payload, idempotencyKey);
  if (!res.ok) {
    shipment.errorDetail = res.message;
    await shipment.save();
    throw new BadRequestException(res.message);
  }

  applySkydropxShipmentSnapshot(
    shipment,
    res.data,
    matchedRate,
    printingFormat,
  );
  shipment.skydropxRateId = dto.rateId;
  shipment.skydropxQuotationId =
    dto.quotationId ?? shipment.skydropxQuotationId ?? null;
  shipment.originSnapshot = originSnapshot;
  shipment.parcel = {
    ...parcel,
    packageType,
    consignmentNote,
    packageContent,
  };
  shipment.updatedBy = actorId;
  shipment.errorDetail = null;

  appendUniqueTrackingEvent(shipment, {
    eventId: `label-purchased:${shipment.skydropxShipmentId ?? shipment.shipmentCode}`,
    status: shipment.status,
    rawStatus: shipment.skydropxWorkflowStatus ?? "created",
    description: shipment.trackingNumber
      ? `Guía ${shipment.trackingNumber} generada con ${shipment.carrierDisplayName || "transportadora"}.`
      : "Guía solicitada a Skydropx; esperando confirmación de etiqueta.",
    location: originSnapshot.city,
    occurredAt: new Date(),
    source: "system",
  });

  await shipment.save();
  await syncLinkedShopOrderFromShipment(deps.orderModel, shipment);

  await deps.securityAudit.recordEvent({
    requestId: auditCtx.requestId,
    eventType: "SKYDROPX_LABEL_PURCHASED",
    severity: AuditSeverity.INFO,
    clientIp: auditCtx.clientIp,
    method: auditCtx.method,
    path: auditCtx.path,
    statusCode: 201,
    userId: actorId,
    userAgent: auditCtx.userAgent,
    details: {
      shipmentCode: shipment.shipmentCode,
      orderNumber: shipment.orderNumber,
      skydropxShipmentId: shipment.skydropxShipmentId,
      carrierName: shipment.carrierName,
      labelPrice: shipment.labelPrice,
    },
  });

  if (
    config.notifyCustomerOnTrackingChange &&
    shipment.userId &&
    shipment.status === ShipmentStatus.LABEL_READY &&
    shipment.lastNotifiedStatus !== ShipmentStatus.LABEL_READY
  ) {
    shipment.lastNotifiedStatus = ShipmentStatus.LABEL_READY;
    await shipment.save();
    await dispatchRealtimeShipmentNotification(buildNotificationDeps(deps), {
      userId: shipment.userId,
      shipmentCode: shipment.shipmentCode,
      orderNumber: shipment.orderNumber,
      status: ShipmentStatus.LABEL_READY,
      carrierDisplayName: shipment.carrierDisplayName,
      trackingNumber: shipment.trackingNumber,
      trackingUrl: shipment.trackingUrl,
      location: originSnapshot.city,
    });
  }

  return formatStaffShipmentView(shipment, true);
}
