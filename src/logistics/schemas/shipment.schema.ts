import { Prop, Schema, SchemaFactory } from "@nestjs/mongoose";
import { Document, Schema as MongooseSchema } from "mongoose";
import {
  ShipmentSourceType,
  ShipmentStatus,
  type ShipmentInternalNote,
  type ShipmentOriginSnapshot,
  type ShipmentParcelSnapshot,
  type ShipmentRecipientSummary,
  type ShipmentTrackingEventRecord,
} from "../skydropx.types";

export type ShipmentDocument = Shipment & Document;

const TrackingEventSubSchema = new MongooseSchema(
  {
    eventId: { type: String, required: true },
    status: {
      type: String,
      required: true,
      enum: Object.values(ShipmentStatus),
    },
    rawStatus: { type: String, default: null },
    description: { type: String, required: true },
    location: { type: String, default: null },
    occurredAt: { type: Date, required: true },
    source: {
      type: String,
      required: true,
      enum: ["skydropx_webhook", "skydropx_poll", "staff_manual", "system"],
      default: "system",
    },
  },
  { _id: false },
);

const InternalNoteSubSchema = new MongooseSchema(
  {
    note: { type: String, required: true },
    authorId: { type: String, required: true },
    authorName: { type: String, required: true },
    createdAt: { type: Date, default: () => new Date() },
  },
  { _id: false },
);

@Schema({ timestamps: true, collection: "shipments" })
export class Shipment {
  @Prop({ type: String, required: true, unique: true, index: true })
  shipmentCode!: string;

  @Prop({
    type: String,
    required: true,
    enum: Object.values(ShipmentSourceType),
    default: ShipmentSourceType.SHOP_ORDER,
    index: true,
  })
  sourceType!: ShipmentSourceType;

  @Prop({ type: String, default: null })
  orderNumber!: string | null;

  @Prop({ type: String, default: null })
  orderId!: string | null;

  @Prop({ type: String, default: null })
  relatedReference!: string | null;

  @Prop({ type: String, default: null, index: true })
  userId!: string | null;

  @Prop({ type: String, default: null, index: true })
  branchId!: string | null;

  @Prop({ type: String, default: null })
  branchCode!: string | null;

  @Prop({ type: String, default: null })
  branchName!: string | null;

  @Prop({ type: String, default: null })
  skydropxQuotationId!: string | null;

  @Prop({ type: String, default: null })
  skydropxRateId!: string | null;

  @Prop({ type: String, default: null })
  skydropxOrderId!: string | null;

  @Prop({ type: String, default: null })
  skydropxShipmentId!: string | null;

  @Prop({ type: String, default: null })
  skydropxPickupId!: string | null;

  @Prop({ type: String, default: null })
  carrierName!: string | null;

  @Prop({ type: String, default: null })
  carrierDisplayName!: string | null;

  @Prop({ type: String, default: null })
  serviceName!: string | null;

  @Prop({ type: String, default: null })
  serviceCode!: string | null;

  @Prop({ type: String, required: true, default: "COP" })
  currency!: string;

  @Prop({ type: Number, required: true, default: 0 })
  quotedPrice!: number;

  @Prop({ type: Number, default: null })
  labelPrice!: number | null;

  @Prop({ type: Number, default: null })
  protectedValue!: number | null;

  @Prop({ type: Number, default: null })
  estimatedDays!: number | null;

  @Prop({ type: Date, default: null })
  estimatedDeliveryAt!: Date | null;

  @Prop({
    type: String,
    required: true,
    enum: Object.values(ShipmentStatus),
    default: ShipmentStatus.QUOTE_PENDING,
    index: true,
  })
  status!: ShipmentStatus;

  @Prop({ type: String, default: null })
  skydropxWorkflowStatus!: string | null;

  @Prop({ type: String, default: null })
  skydropxTrackingStatus!: string | null;

  @Prop({ type: String, default: null })
  trackingNumber!: string | null;

  @Prop({ type: String, default: null })
  trackingUrl!: string | null;

  @Prop({ type: String, default: null })
  labelUrl!: string | null;

  @Prop({ type: String, default: null })
  printingFormat!: string | null;

  @Prop({ type: String, default: null })
  errorDetail!: string | null;

  @Prop({ type: Object, default: null })
  recipientSummary!: ShipmentRecipientSummary | null;

  /**
   * NIST CSF 2.0 PR.DS-01 / Ley 1581:
   * Full recipient shipping PII (name, street, phone, email, reference)
   * encrypted at rest with AES-256-GCM (`enc:v1:...`).
   */
  @Prop({ type: String, default: null })
  recipientPiiEncrypted!: string | null;

  @Prop({ type: Object, default: null })
  originSnapshot!: ShipmentOriginSnapshot | null;

  @Prop({ type: Object, default: null })
  parcel!: ShipmentParcelSnapshot | null;

  @Prop({ type: [TrackingEventSubSchema], default: [] })
  trackingEvents!: ShipmentTrackingEventRecord[];

  @Prop({ type: Date, default: null })
  lastTrackingSyncAt!: Date | null;

  @Prop({ type: String, default: null })
  lastNotifiedStatus!: string | null;

  @Prop({ type: Date, default: null })
  deliveredAt!: Date | null;

  @Prop({ type: Date, default: null })
  cancelledAt!: Date | null;

  @Prop({ type: String, default: null })
  cancellationReason!: string | null;

  @Prop({ type: Date, default: null })
  pickupScheduledFrom!: Date | null;

  @Prop({ type: Date, default: null })
  pickupScheduledTo!: Date | null;

  @Prop({ type: String, default: null })
  pickupStatus!: string | null;

  @Prop({ type: String, default: null })
  pickupManifestUrl!: string | null;

  @Prop({ type: String, default: null })
  createdBy!: string | null;

  @Prop({ type: String, default: null })
  updatedBy!: string | null;

  @Prop({ type: [InternalNoteSubSchema], default: [] })
  internalNotes!: ShipmentInternalNote[];

  createdAt?: Date;
  updatedAt?: Date;
}

export const ShipmentSchema = SchemaFactory.createForClass(Shipment);

ShipmentSchema.index({ userId: 1, createdAt: -1 });
ShipmentSchema.index({ orderNumber: 1 }, { sparse: true });
ShipmentSchema.index({ branchId: 1, status: 1, createdAt: -1 });
ShipmentSchema.index({ skydropxShipmentId: 1 }, { unique: true, sparse: true });
ShipmentSchema.index({ trackingNumber: 1 }, { sparse: true });
ShipmentSchema.index({ status: 1, lastTrackingSyncAt: 1 });
