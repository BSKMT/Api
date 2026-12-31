import { BadRequestException } from "@nestjs/common";
import { encryptSensitiveField } from "../common/crypto/field-encryption.helper";
import {
  buildRecipientSummary,
  generateShipmentCode,
  resolveOriginAddressForBranch,
} from "./logistics-parcel.helpers";
import { resolveOriginBranch } from "./logistics-address.helpers";
import { formatStaffShipmentView } from "./logistics-views.helpers";
import { executePurchaseLabelForShipmentDocument } from "./logistics-label-purchase.helpers";
import type { LogisticsDeps } from "./logistics-context.types";
import {
  ShipmentStatus,
  type ShipmentParcelSnapshot,
  type SkydropxAuditContext,
  type StructuredShippingAddress,
} from "./skydropx.types";
import type { CreateManualShipmentDto } from "./dto/logistics.dto";

export async function executeCreateManualShipment(
  deps: LogisticsDeps,
  dto: CreateManualShipmentDto,
  actorId: string,
  enforcedBranchId: string | null,
  auditCtx: SkydropxAuditContext,
): Promise<Record<string, unknown>> {
  const config = await deps.skydropxConfig.assertOperational();
  const targetBranchId =
    enforcedBranchId ?? dto.branchId ?? config.defaultOriginBranchId;
  const branch = await resolveOriginBranch(
    deps.branchModel,
    targetBranchId,
    config.defaultOriginBranchId,
  );
  const { snapshot: originSnapshot } = resolveOriginAddressForBranch(
    branch,
    config,
  );

  const dest: StructuredShippingAddress = {
    name: dto.destination.name.trim(),
    company: dto.destination.company?.trim() || null,
    street1: dto.destination.street1.trim(),
    apartmentNumber: dto.destination.apartmentNumber?.trim() || null,
    areaLevel1: dto.destination.areaLevel1.trim(),
    areaLevel2: dto.destination.areaLevel2.trim(),
    areaLevel3: dto.destination.areaLevel3?.trim() || null,
    postalCode: dto.destination.postalCode.replace(/\D/g, ""),
    countryCode: (dto.destination.countryCode || "CO").toUpperCase(),
    phone: dto.destination.phone.trim(),
    email: dto.destination.email.trim().toLowerCase(),
    reference: dto.destination.reference.trim(),
  };

  const def = config.defaultParcel;
  const parcel: ShipmentParcelSnapshot = {
    weightKg: dto.parcel.weightKg,
    lengthCm: dto.parcel.lengthCm,
    widthCm: dto.parcel.widthCm,
    heightCm: dto.parcel.heightCm,
    declaredAmount: dto.parcel.declaredAmount ?? 100_000,
    packageType: dto.parcel.packageType || def.packageType || "4G",
    consignmentNote:
      dto.parcel.consignmentNote || def.consignmentNote || "53101800",
    packageContent: dto.parcel.packageContent || def.packageContent,
    itemsCount: 1,
  };

  const shipment = await deps.shipmentModel.create({
    shipmentCode: generateShipmentCode(),
    sourceType: dto.sourceType,
    orderNumber: null,
    orderId: null,
    relatedReference: dto.relatedReference?.trim() || null,
    userId: dto.recipientUserId ?? null,
    branchId: originSnapshot.branchId,
    branchCode: originSnapshot.branchCode,
    branchName: originSnapshot.branchName,
    skydropxQuotationId: dto.quotationId ?? null,
    skydropxRateId: dto.rateId ?? null,
    currency: "COP",
    quotedPrice: 0,
    status: ShipmentStatus.QUOTE_PENDING,
    recipientSummary: buildRecipientSummary(dest),
    recipientPiiEncrypted: encryptSensitiveField(dest) ?? null,
    originSnapshot,
    parcel,
    trackingEvents: [
      {
        eventId: `created:${Date.now()}`,
        status: ShipmentStatus.QUOTE_PENDING,
        rawStatus: "created",
        description: `Despacho físico (${dto.sourceType}) registrado por staff BSKMT.`,
        location: originSnapshot.city,
        occurredAt: new Date(),
        source: "staff_manual",
      },
    ],
    createdBy: actorId,
  });

  if (dto.purchaseLabelNow) {
    if (!dto.rateId) {
      throw new BadRequestException(
        "Debes proporcionar rateId para comprar la guía inmediatamente.",
      );
    }
    if (!dto.confirmPurchase) {
      throw new BadRequestException(
        "Debes confirmar explícitamente la compra de la guía (confirmPurchase: true).",
      );
    }
    return executePurchaseLabelForShipmentDocument(
      deps,
      shipment,
      {
        rateId: dto.rateId,
        quotationId: dto.quotationId,
        confirmPurchase: true,
        printingFormat: dto.printingFormat,
        protected: dto.protected,
        declaredValue: dto.declaredValue,
        packageType: parcel.packageType,
        consignmentNote: parcel.consignmentNote,
        packageContent: parcel.packageContent,
      },
      actorId,
      auditCtx,
    );
  }

  return formatStaffShipmentView(shipment, true);
}
