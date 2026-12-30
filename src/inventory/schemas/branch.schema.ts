import { Prop, Schema, SchemaFactory } from "@nestjs/mongoose";
import { Document } from "mongoose";

export type BranchDocument = Branch & Document;

export enum BranchType {
  STORE = "STORE",
  WAREHOUSE = "WAREHOUSE",
  POPUP = "POPUP",
  VIRTUAL = "VIRTUAL",
}

export enum BranchStatus {
  ACTIVE = "ACTIVE",
  INACTIVE = "INACTIVE",
}

export interface BranchCoordinates {
  lat: number;
  lng: number;
}

@Schema({ timestamps: true, collection: "branches" })
export class Branch {
  @Prop({ required: true, unique: true, uppercase: true, trim: true })
  code!: string;

  @Prop({ required: true, unique: true, lowercase: true, trim: true })
  slug!: string;

  @Prop({ required: true, trim: true })
  name!: string;

  @Prop({
    required: true,
    enum: Object.values(BranchType),
    default: BranchType.STORE,
  })
  type!: BranchType;

  @Prop({
    required: true,
    enum: Object.values(BranchStatus),
    default: BranchStatus.ACTIVE,
  })
  status!: BranchStatus;

  @Prop({ default: false })
  isDefault!: boolean;

  @Prop({ default: true })
  isOnlineFulfillmentEnabled!: boolean;

  @Prop({ default: true })
  allowsPickup!: boolean;

  @Prop({ default: true })
  allowsPosSales!: boolean;

  @Prop({ type: String, default: null })
  address!: string | null;

  @Prop({ type: String, default: null })
  city!: string | null;

  @Prop({ type: String, default: null })
  department!: string | null;

  @Prop({ type: String, default: null })
  postalCode?: string | null;

  @Prop({ type: String, default: "CO" })
  countryCode?: string;

  @Prop({ type: String, default: null })
  addressReference?: string | null;

  @Prop({ type: String, default: null })
  contactName?: string | null;

  @Prop({ type: String, default: null })
  skydropxAddressTemplateId?: string | null;

  @Prop({ type: [Object], default: [] })
  skydropxVerifiedCarriers?: Array<{
    carrier: string;
    status: string;
    checkedAt?: Date;
  }>;

  @Prop({ type: String, default: null })
  phone!: string | null;

  @Prop({ type: String, default: null })
  email!: string | null;

  @Prop({ type: String, default: null })
  schedule!: string | null;

  @Prop({ type: Object, default: null })
  coordinates!: BranchCoordinates | null;

  @Prop({ type: String, default: null })
  alegraWarehouseId!: string | null;

  @Prop({ type: String, default: null })
  alegraWarehouseName!: string | null;

  @Prop({ type: String, default: null })
  alegraSellerId!: string | null;

  @Prop({ type: String, default: null })
  alegraBankAccountId!: string | null;

  @Prop({ type: String, default: null })
  alegraNumberTemplateId!: string | null;

  @Prop({ type: Date, default: null })
  lastSyncedAt!: Date | null;

  @Prop({ type: String, default: null })
  managerUserId!: string | null;

  @Prop({ type: String, default: null })
  managerName!: string | null;

  createdAt?: Date;
  updatedAt?: Date;
}

export const BranchSchema = SchemaFactory.createForClass(Branch);

BranchSchema.index({ status: 1, isDefault: -1 });
BranchSchema.index({ alegraWarehouseId: 1 }, { unique: true, sparse: true });
