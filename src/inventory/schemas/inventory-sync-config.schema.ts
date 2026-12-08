import { Prop, Schema, SchemaFactory } from "@nestjs/mongoose";
import { Document } from "mongoose";

export type InventorySyncConfigDocument = InventorySyncConfig & Document;

export enum SyncRunStatus {
  OK = "OK",
  PARTIAL = "PARTIAL",
  ERROR = "ERROR",
}

@Schema({ timestamps: true, collection: "inventory_sync_configs" })
export class InventorySyncConfig {
  @Prop({ required: true, unique: true, default: "global" })
  key!: string;

  @Prop({ default: true })
  syncEnabled!: boolean;

  @Prop({ default: true })
  autoSyncProductsToAlegra!: boolean;

  @Prop({ default: true })
  autoSyncEventsToAlegra!: boolean;

  @Prop({ default: true })
  autoSyncCoursesToAlegra!: boolean;

  /**
   * When true, checkout/registration queries Alegra live (GET /items/:id)
   * right before reserving stock so POS sales made seconds ago cannot cause overselling.
   */
  @Prop({ default: true })
  strictLiveCheckOnCheckout!: boolean;

  /**
   * When true, if Alegra API is unreachable during checkout on low-stock items,
   * fail-closed (block online sale until Alegra recovers). When false, fall back
   * to local MongoDB stock with warning log.
   */
  @Prop({ default: false })
  strictFailClosedOnAlegraError!: boolean;

  @Prop({ default: 3 })
  lowStockAlertThreshold!: number;

  /**
   * Minutes an unpaid online order holds stock before automatic release.
   * Default 30 minutes (tighter than 60m because BSKMT handles counted units).
   */
  @Prop({ default: 30 })
  pendingOrderHoldMinutes!: number;

  @Prop({ default: 2 })
  reconcileIntervalMinutes!: number;

  @Prop({ type: String, default: null })
  defaultOnlineBranchId!: string | null;

  @Prop({ type: String, default: null })
  defaultAlegraWarehouseId!: string | null;

  @Prop({ default: true })
  posSalesPollingEnabled!: boolean;

  @Prop({ default: false })
  webhooksEnabled!: boolean;

  @Prop({ type: Date, default: null })
  lastFullSyncAt!: Date | null;

  @Prop({
    type: String,
    enum: [...Object.values(SyncRunStatus), null],
    default: null,
  })
  lastFullSyncStatus!: SyncRunStatus | null;

  @Prop({ type: Object, default: null })
  lastFullSyncSummary!: Record<string, unknown> | null;

  @Prop({ type: Date, default: null })
  lastPosInvoicePollAt!: Date | null;

  @Prop({ type: String, default: null })
  lastProcessedAlegraInvoiceId!: string | null;

  @Prop({ type: String, default: null })
  updatedBy!: string | null;

  /**
   * Distributed single-flight lease preventing concurrent full reconciliations
   * from exhausting Alegra's 150 req/min rate limit or racing product writes.
   */
  @Prop({ type: Date, default: null })
  reconcileLockUntil?: Date | null;

  createdAt?: Date;
  updatedAt?: Date;
}

export const InventorySyncConfigSchema =
  SchemaFactory.createForClass(InventorySyncConfig);
