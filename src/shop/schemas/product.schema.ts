import { Prop, Schema, SchemaFactory } from "@nestjs/mongoose";
import { Document, Schema as MongooseSchema } from "mongoose";

export type ProductDocument = Product & Document;

export enum ProductStatus {
  DRAFT = "draft",
  PUBLISHED = "published",
  DISCONTINUED = "discontinued",
}

export enum AlegraCatalogSyncStatus {
  UNLINKED = "UNLINKED",
  SYNCED = "SYNCED",
  PENDING = "PENDING",
  ERROR = "ERROR",
}

export interface BranchStockEntry {
  branchId: string;
  branchCode: string;
  branchName: string;
  alegraWarehouseId: string | null;
  stock: number;
  reserved: number;
  available: number;
  minStock: number;
  updatedAt: Date;
}

export const BranchStockEntrySchema = new MongooseSchema(
  {
    branchId: { type: String, required: true },
    branchCode: { type: String, required: true },
    branchName: { type: String, required: true },
    alegraWarehouseId: { type: String, default: null },
    stock: { type: Number, required: true, default: 0 },
    reserved: { type: Number, required: true, default: 0 },
    available: { type: Number, required: true, default: 0 },
    minStock: { type: Number, required: true, default: 2 },
    updatedAt: { type: Date, default: () => new Date() },
  },
  { _id: false },
);

@Schema({ timestamps: true, optimisticConcurrency: true })
export class Product {
  @Prop({ required: true, unique: true, index: true })
  slug!: string;

  @Prop({ required: true })
  name!: string;

  @Prop({ required: true })
  collectionName!: string;

  @Prop({ type: String, default: null })
  description!: string | null;

  @Prop({ type: String, default: null })
  image!: string | null;

  @Prop({ required: true })
  publicPrice!: number;

  @Prop({ required: true, default: 20 })
  memberDiscountPercent!: number;

  @Prop({ required: true, default: 0 })
  stock!: number;

  @Prop({ type: String, default: null })
  sku?: string | null;

  @Prop({ type: String, default: null })
  barcode?: string | null;

  @Prop({ type: Number, default: 0 })
  unitCost?: number;

  @Prop({ type: Number, default: 3 })
  lowStockThreshold?: number;

  @Prop({ default: true })
  trackInventory?: boolean;

  @Prop({ default: false })
  allowBackorder?: boolean;

  @Prop({ type: String, default: null })
  alegraItemId?: string | null;

  @Prop({
    type: String,
    enum: Object.values(AlegraCatalogSyncStatus),
    default: AlegraCatalogSyncStatus.UNLINKED,
  })
  alegraSyncStatus?: AlegraCatalogSyncStatus;

  @Prop({ type: Date, default: null })
  alegraLastSyncedAt?: Date | null;

  @Prop({ type: String, default: null })
  alegraLastSyncError?: string | null;

  @Prop({ type: [BranchStockEntrySchema], default: [] })
  branchStocks?: BranchStockEntry[];

  @Prop({ type: Boolean, default: true })
  requiresShipping?: boolean;

  @Prop({ type: Number, default: 0.6 })
  weightKg?: number;

  @Prop({ type: Number, default: 35 })
  lengthCm?: number;

  @Prop({ type: Number, default: 25 })
  widthCm?: number;

  @Prop({ type: Number, default: 10 })
  heightCm?: number;

  @Prop({ type: String, default: "4G" })
  packageType?: string | null;

  @Prop({ type: String, default: "53101800" })
  consignmentNote?: string | null;

  @Prop({ type: Boolean, default: false })
  freeShipping?: boolean;

  @Prop({ default: false })
  isNewProduct!: boolean;

  @Prop({ default: true })
  featured!: boolean;

  @Prop({
    required: true,
    enum: Object.values(ProductStatus),
    default: ProductStatus.PUBLISHED,
  })
  status!: string;
}

export const ProductSchema = SchemaFactory.createForClass(Product);

ProductSchema.index({ status: 1, featured: -1 });
ProductSchema.index({ collectionName: 1, status: 1 });
ProductSchema.index({ alegraItemId: 1 }, { sparse: true });
ProductSchema.index({ sku: 1 }, { sparse: true });
ProductSchema.index({ barcode: 1 }, { sparse: true });
