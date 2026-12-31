import { Prop, Schema, SchemaFactory } from "@nestjs/mongoose";
import { Document } from "mongoose";
import type {
  SkydropxEnvironment,
  SkydropxPrintingFormat,
} from "../skydropx.types";

export type SkydropxIntegrationConfigDocument = SkydropxIntegrationConfig &
  Document;

export interface SkydropxDefaultOriginAddress {
  name: string;
  company: string;
  street1: string;
  areaLevel1: string;
  areaLevel2: string;
  postalCode: string;
  countryCode: string;
  phone: string;
  email: string;
  reference: string;
  skydropxAddressTemplateId: string | null;
}

export interface SkydropxDefaultParcelConfig {
  weightKg: number;
  lengthCm: number;
  widthCm: number;
  heightCm: number;
  packageType: string;
  consignmentNote: string;
  packageContent: string;
}

@Schema({ timestamps: true, collection: "skydropx_integration_configs" })
export class SkydropxIntegrationConfig {
  @Prop({ type: String, required: true, unique: true, default: "default" })
  configKey!: string;

  @Prop({ type: Boolean, required: true, default: false })
  enabled!: boolean;

  @Prop({
    type: String,
    required: true,
    enum: ["sandbox", "production"],
    default: "production",
  })
  environment!: SkydropxEnvironment;

  @Prop({ type: Boolean, required: true, default: true })
  autoQuoteAtCheckout!: boolean;

  @Prop({ type: Boolean, required: true, default: true })
  autoCreateOrderInSkydropx!: boolean;

  @Prop({ type: Boolean, required: true, default: false })
  autoGenerateLabelOnPaid!: boolean;

  @Prop({ type: Number, default: null })
  freeShippingThresholdCop!: number | null;

  @Prop({ type: Boolean, required: true, default: false })
  legendFreeShipping!: boolean;

  @Prop({ type: Number, required: true, default: 0 })
  handlingFeeCop!: number;

  @Prop({ type: String, default: null })
  defaultOriginBranchId!: string | null;

  @Prop({
    type: Object,
    default: () => ({
      name: "BSK Motorcycle Team",
      company: "BSK Motorcycle Team",
      street1: "Cra 5 A No 36 A Sur 28",
      areaLevel1: "BOGOTÁ D.C.",
      areaLevel2: "BOGOTÁ D.C.",
      postalCode: "110431",
      countryCode: "CO",
      phone: "3169588444",
      email: "contacto@bskmt.com",
      reference: "Sede Central Ayacucho BSKMT",
      skydropxAddressTemplateId: null,
    }),
  })
  defaultOriginAddress!: SkydropxDefaultOriginAddress;

  @Prop({
    type: Object,
    default: () => ({
      weightKg: 0.8,
      lengthCm: 35,
      widthCm: 25,
      heightCm: 10,
      packageType: "4G",
      consignmentNote: "53101800",
      packageContent: "Indumentaria y accesorios BSK Motorcycle Team",
    }),
  })
  defaultParcel!: SkydropxDefaultParcelConfig;

  @Prop({ type: [String], default: [] })
  allowedCarriers!: string[];

  @Prop({ type: Boolean, required: true, default: true })
  requirePickupOnly!: boolean;

  @Prop({
    type: String,
    required: true,
    enum: ["standard", "thermal"],
    default: "standard",
  })
  preferredPrintingFormat!: SkydropxPrintingFormat;

  @Prop({ type: Boolean, required: true, default: false })
  enableProtectionByDefault!: boolean;

  @Prop({ type: Boolean, required: true, default: true })
  notifyCustomerOnTrackingChange!: boolean;

  @Prop({ type: String, default: null })
  updatedBy!: string | null;

  createdAt?: Date;
  updatedAt?: Date;
}

export const SkydropxIntegrationConfigSchema = SchemaFactory.createForClass(
  SkydropxIntegrationConfig,
);
