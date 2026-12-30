import { Prop, Schema, SchemaFactory } from "@nestjs/mongoose";
import { Document } from "mongoose";

export type NotificationDocument = Notification & Document;

export enum NotificationType {
  MEMBERSHIP_ACTIVATED = "membership_activated",
  MEMBERSHIP_INSTALLMENT_PAID = "membership_installment_paid",
  MEMBERSHIP_INSTALLMENT_COMPLETE = "membership_installment_complete",
  MEMBERSHIP_PAYMENT_REJECTED = "membership_payment_rejected",
  MEMBERSHIP_EXPIRED = "membership_expired",
  MEMBERSHIP_GRACE_PERIOD = "membership_grace_period",
  MEMBERSHIP_RENEWAL_REMINDER = "membership_renewal_reminder",
  MEMBERSHIP_REVOKED = "membership_revoked",
  PAYMENT_APPROVED = "payment_approved",
  PAYMENT_REJECTED = "payment_rejected",
  ACCOUNT_DELETION_REJECTED = "account_deletion_rejected",
  // M-4: emitted when a user cancels a paid event registration or
  // course enrollment; tells the user the refund is pending admin
  // review and surfaces the request to admins via the notification feed.
  CANCELLATION_REFUND_REQUESTED = "cancellation_refund_requested",
  INVOICE_CREATED = "invoice_created",
  INVOICE_EMAILED = "invoice_emailed",
  INVOICE_FAILED = "invoice_failed",
  INSURANCE_ISSUANCE_SUBMITTED = "insurance_issuance_submitted",
  INSURANCE_POLICY_ISSUED = "insurance_policy_issued",
  INSURANCE_ISSUANCE_IMPEDIMENTS = "insurance_issuance_impediments",
  ORDER_PAID = "order_paid",
  ORDER_READY_FOR_PICKUP = "order_ready_for_pickup",
  SHIPMENT_CREATED = "shipment_created",
  SHIPMENT_IN_TRANSIT = "shipment_in_transit",
  SHIPMENT_OUT_FOR_DELIVERY = "shipment_out_for_delivery",
  SHIPMENT_DELIVERED = "shipment_delivered",
  SHIPMENT_EXCEPTION = "shipment_exception",
  SHIPMENT_CANCELLED = "shipment_cancelled",
}

export enum NotificationPriority {
  LOW = "low",
  MEDIUM = "medium",
  HIGH = "high",
}

@Schema({ timestamps: true, collection: "notifications" })
export class Notification {
  @Prop({ required: true, index: true })
  userId!: string;

  @Prop({
    required: true,
    enum: Object.values(NotificationType),
  })
  type!: string;

  @Prop({ required: true })
  title!: string;

  @Prop({ required: true })
  message!: string;

  @Prop({
    required: true,
    enum: Object.values(NotificationPriority),
    default: NotificationPriority.MEDIUM,
  })
  priority!: string;

  @Prop({ default: false })
  read!: boolean;

  @Prop({ type: Object, default: {} })
  metadata!: Record<string, unknown>;

  @Prop()
  relatedReference!: string;

  createdAt!: Date;

  updatedAt!: Date;
}

export const NotificationSchema = SchemaFactory.createForClass(Notification);

NotificationSchema.index({ userId: 1, read: 1, createdAt: -1 });
NotificationSchema.index(
  { userId: 1, type: 1, relatedReference: 1 },
  { sparse: true },
);
