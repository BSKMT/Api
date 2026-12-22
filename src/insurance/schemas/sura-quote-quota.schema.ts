import { Prop, Schema, SchemaFactory } from "@nestjs/mongoose";
import { Document } from "mongoose";

export type SuraQuoteQuotaDocument = SuraQuoteQuota & Document;

/**
 * Atomic per-user daily quota & inflight lease for SURA quotes (NIST PR.IR-04).
 * Prevents concurrent TOCTOU races and counts failed upstream 400 attempts.
 */
@Schema({ timestamps: true, collection: "sura_quote_quotas" })
export class SuraQuoteQuota {
  @Prop({ required: true })
  userId!: string;

  /** UTC YYYY-MM-DD day bucket */
  @Prop({ required: true })
  dayKey!: string;

  @Prop({ required: true, default: 0 })
  count!: number;

  @Prop({ type: Date, default: null })
  inflightUntil!: Date | null;

  @Prop({ type: Date, default: () => new Date() })
  expiresAt!: Date;
}

export const SuraQuoteQuotaSchema =
  SchemaFactory.createForClass(SuraQuoteQuota);

SuraQuoteQuotaSchema.index({ userId: 1, dayKey: 1 }, { unique: true });
SuraQuoteQuotaSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 172_800 });
