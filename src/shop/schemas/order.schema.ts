import { Prop, Schema, SchemaFactory } from "@nestjs/mongoose";
import { Document } from "mongoose";

export type OrderDocument = Order & Document;

export enum OrderStatus {
  PENDING = "PENDING",
  PAID = "PAID",
  SHIPPED = "SHIPPED",
  DELIVERED = "DELIVERED",
  CANCELLED = "CANCELLED",
}

export enum OrderFulfillmentType {
  SHIPPING = "SHIPPING",
  PICKUP = "PICKUP",
}

export enum OrderAlegraSyncStatus {
  PENDING = "PENDING",
  INVOICED = "INVOICED",
  ADJUSTED = "ADJUSTED",
  RESTORED = "RESTORED",
  FAILED = "FAILED",
}

export interface OrderShippingDestination {
  recipientName?: string | null;
  phone?: string | null;
  email?: string | null;
  street1?: string | null;
  apartmentNumber?: string | null;
  neighborhood?: string | null;
  city?: string | null;
  department?: string | null;
  postalCode?: string | null;
  countryCode?: string | null;
  reference?: string | null;
}

@Schema({ timestamps: true })
export class OrderItem {
  @Prop({ required: true })
  productSlug!: string;

  @Prop({ required: true })
  productName!: string;

  @Prop({ required: true })
  unitPrice!: number;

  @Prop({ required: true })
  quantity!: number;

  @Prop({ required: true })
  subtotal!: number;

  @Prop({ type: String, default: null })
  sku?: string | null;

  @Prop({ type: String, default: null })
  alegraItemId?: string | null;

  @Prop({ type: String, default: null })
  branchId?: string | null;

  @Prop({ type: String, default: null })
  alegraWarehouseId?: string | null;
}

@Schema({ timestamps: true })
export class Order {
  @Prop({ required: true, index: true })
  userId!: string;

  @Prop({ required: true, unique: true })
  orderNumber!: string;

  @Prop({ type: [Object], default: [] })
  items!: OrderItem[];

  @Prop({ required: true })
  total!: number;

  @Prop({ type: Number, default: null })
  itemsSubtotal?: number | null;

  @Prop({ type: Number, required: true, default: 0 })
  shippingCost?: number;

  @Prop({ type: String, default: null })
  shippingQuoteId?: string | null;

  @Prop({ type: String, default: null })
  shippingRateId?: string | null;

  @Prop({ type: String, default: null })
  carrierName?: string | null;

  @Prop({ type: String, default: null })
  carrierServiceName?: string | null;

  @Prop({ type: Number, default: null })
  estimatedDeliveryDays?: number | null;

  @Prop({ type: String, default: null })
  shipmentId?: string | null;

  @Prop({ type: String, default: null })
  shipmentStatus?: string | null;

  @Prop({ type: String, default: null })
  trackingUrl?: string | null;

  @Prop({ type: Object, default: null })
  shippingDestination?: OrderShippingDestination | null;

  @Prop({ required: true, default: 0 })
  memberDiscount!: number;

  @Prop({
    required: true,
    default: OrderStatus.PENDING,
    enum: Object.values(OrderStatus),
  })
  status!: OrderStatus;

  @Prop({
    type: String,
    enum: Object.values(OrderFulfillmentType),
    default: OrderFulfillmentType.SHIPPING,
  })
  fulfillmentType?: OrderFulfillmentType;

  @Prop({ type: String, default: null, index: true })
  branchId?: string | null;

  @Prop({ type: String, default: null })
  branchCode?: string | null;

  @Prop({ type: String, default: null })
  branchName?: string | null;

  @Prop({ type: String, default: null })
  alegraWarehouseId?: string | null;

  @Prop({ type: Date, default: null })
  reservationExpiresAt?: Date | null;

  @Prop({ default: false })
  alegraStockDeducted?: boolean;

  @Prop({
    type: String,
    enum: Object.values(OrderAlegraSyncStatus),
    default: OrderAlegraSyncStatus.PENDING,
  })
  alegraSyncStatus?: OrderAlegraSyncStatus;

  @Prop({ type: String, default: null })
  transactionReference!: string | null;

  @Prop({ type: String, default: null })
  trackingNumber!: string | null;

  @Prop({ type: String, default: null })
  shippingAddress!: string | null;
}

export const OrderSchema = SchemaFactory.createForClass(Order);
OrderSchema.index({ userId: 1, createdAt: -1 });
OrderSchema.index({ status: 1, createdAt: 1 });
OrderSchema.index({ branchId: 1, status: 1, createdAt: -1 });
