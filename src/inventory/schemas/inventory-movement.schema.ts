import { Prop, Schema, SchemaFactory } from "@nestjs/mongoose";
import { Document } from "mongoose";

export type InventoryMovementDocument = InventoryMovement & Document;

export enum InventoryEntityType {
  PRODUCT = "PRODUCT",
  EVENT = "EVENT",
  COURSE = "COURSE",
}

export enum InventoryMovementType {
  ONLINE_RESERVE = "ONLINE_RESERVE",
  ONLINE_SALE = "ONLINE_SALE",
  ONLINE_RELEASE = "ONLINE_RELEASE",
  POS_SALE = "POS_SALE",
  POS_VOID = "POS_VOID",
  MANUAL_IN = "MANUAL_IN",
  MANUAL_OUT = "MANUAL_OUT",
  TRANSFER_OUT = "TRANSFER_OUT",
  TRANSFER_IN = "TRANSFER_IN",
  ALEGRA_RECONCILE = "ALEGRA_RECONCILE",
  INITIAL_SYNC = "INITIAL_SYNC",
}

export enum InventoryReferenceType {
  ORDER = "ORDER",
  EVENT_REGISTRATION = "EVENT_REGISTRATION",
  COURSE_ENROLLMENT = "COURSE_ENROLLMENT",
  ALEGRA_INVOICE = "ALEGRA_INVOICE",
  ALEGRA_ADJUSTMENT = "ALEGRA_ADJUSTMENT",
  ALEGRA_TRANSFER = "ALEGRA_TRANSFER",
  ADMIN_MANUAL = "ADMIN_MANUAL",
  CRON_RECONCILE = "CRON_RECONCILE",
}

@Schema({ timestamps: true, collection: "inventory_movements" })
export class InventoryMovement {
  @Prop({
    required: true,
    enum: Object.values(InventoryEntityType),
    index: true,
  })
  entityType!: InventoryEntityType;

  @Prop({ required: true, index: true })
  entitySlug!: string;

  @Prop({ required: true })
  entityName!: string;

  @Prop({ type: String, default: null })
  sku!: string | null;

  @Prop({ type: String, default: null, index: true })
  branchId!: string | null;

  @Prop({ type: String, default: null })
  branchCode!: string | null;

  @Prop({ type: String, default: null })
  branchName!: string | null;

  @Prop({ type: String, default: null, index: true })
  alegraItemId!: string | null;

  @Prop({ type: String, default: null })
  alegraWarehouseId!: string | null;

  @Prop({
    required: true,
    enum: Object.values(InventoryMovementType),
    index: true,
  })
  movementType!: InventoryMovementType;

  @Prop({ required: true })
  quantityDelta!: number;

  @Prop({ required: true })
  previousStock!: number;

  @Prop({ required: true })
  newStock!: number;

  @Prop({
    required: true,
    enum: Object.values(InventoryReferenceType),
  })
  referenceType!: InventoryReferenceType;

  @Prop({ required: true, index: true })
  referenceId!: string;

  @Prop({ type: String, default: null })
  idempotencyKey!: string | null;

  @Prop({ default: false })
  alegraSynced!: boolean;

  @Prop({ type: String, default: null })
  alegraDocumentId!: string | null;

  @Prop({ type: String, default: null })
  notes!: string | null;

  @Prop({ type: String, default: null })
  actorId!: string | null;

  @Prop({ type: String, default: null })
  actorName!: string | null;

  createdAt?: Date;
  updatedAt?: Date;
}

export const InventoryMovementSchema =
  SchemaFactory.createForClass(InventoryMovement);

InventoryMovementSchema.index({ createdAt: -1 });
InventoryMovementSchema.index({ entityType: 1, entitySlug: 1, createdAt: -1 });
InventoryMovementSchema.index({ branchId: 1, createdAt: -1 });
InventoryMovementSchema.index(
  { idempotencyKey: 1 },
  { unique: true, sparse: true },
);

const IMMUTABLE_MOVEMENT_ERROR =
  "Violación de integridad: el kardex de movimientos de inventario es inmutable (NIST CSF 2.0 RS.AN-06).";

// RS.AN-06: Enforce append-only immutability on the inventory ledger.
InventoryMovementSchema.pre("save", function () {
  if (!this.isNew) {
    throw new Error(IMMUTABLE_MOVEMENT_ERROR);
  }
});

InventoryMovementSchema.pre(
  ["updateOne", "deleteOne"],
  { document: true, query: true },
  function () {
    throw new Error(IMMUTABLE_MOVEMENT_ERROR);
  },
);

InventoryMovementSchema.pre(
  [
    "updateMany",
    "findOneAndUpdate",
    "deleteMany",
    "findOneAndDelete",
    "findOneAndReplace",
    "replaceOne",
  ],
  function () {
    throw new Error(IMMUTABLE_MOVEMENT_ERROR);
  },
);
