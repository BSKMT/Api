import { Prop, Schema, SchemaFactory } from "@nestjs/mongoose";
import { Document } from "mongoose";
import type {
  QuotedRateView,
  ShipmentOriginSnapshot,
  ShipmentParcelSnapshot,
} from "../skydropx.types";

export type ShippingQuotationDocument = ShippingQuotation & Document;

@Schema({ timestamps: true, collection: "shipping_quotations" })
export class ShippingQuotation {
  @Prop({ type: String, required: true, index: true })
  userId!: string;

  @Prop({ type: String, required: true, unique: true, index: true })
  skydropxQuotationId!: string;

  @Prop({ type: String, default: null })
  branchId!: string | null;

  @Prop({ type: String, required: true })
  originPostalCode!: string;

  @Prop({ type: String, required: true })
  destinationPostalCode!: string;

  @Prop({ type: String, required: true })
  destinationCity!: string;

  @Prop({ type: String, required: true })
  destinationDepartment!: string;

  @Prop({ type: String, required: true, default: "CO" })
  destinationCountryCode!: string;

  @Prop({ type: Object, required: true })
  originSnapshot!: ShipmentOriginSnapshot;

  @Prop({ type: Object, required: true })
  parcel!: ShipmentParcelSnapshot;

  @Prop({ type: [Object], default: [] })
  rates!: QuotedRateView[];

  @Prop({ type: Boolean, required: true, default: false })
  freeShippingApplied!: boolean;

  @Prop({ type: String, default: null })
  cartFingerprint?: string | null;

  @Prop({ type: Number, default: null })
  itemsSubtotal?: number | null;

  @Prop({ type: Boolean, default: false })
  isCustomParcel?: boolean;

  @Prop({ type: String, default: null })
  consumedOrderNumber?: string | null;

  @Prop({ type: Date, required: true })
  expiresAt!: Date;

  createdAt?: Date;
  updatedAt?: Date;
}

export const ShippingQuotationSchema =
  SchemaFactory.createForClass(ShippingQuotation);

ShippingQuotationSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
ShippingQuotationSchema.index({ userId: 1, createdAt: -1 });
