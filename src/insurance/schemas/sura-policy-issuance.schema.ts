import { Prop, Schema, SchemaFactory } from "@nestjs/mongoose";
import { Document } from "mongoose";
import type {
  SuraEnvironment,
  SuraIssuanceStatus,
  SuraModality,
} from "../sura.types";

export type SuraPolicyIssuanceDocument = SuraPolicyIssuance & Document;

@Schema({ _id: false })
export class SuraIssuanceStatusEvent {
  @Prop({ type: String, required: true })
  status!: SuraIssuanceStatus;

  @Prop({ type: String, default: null })
  suraEstado!: string | null;

  @Prop({ type: String, default: null })
  message!: string | null;

  @Prop({ type: Date, required: true, default: () => new Date() })
  at!: Date;
}

@Schema({ _id: false })
export class SuraInternalNote {
  @Prop({ type: String, required: true })
  authorId!: string;

  @Prop({ type: String, required: true })
  authorName!: string;

  @Prop({ type: String, required: true })
  note!: string;

  @Prop({ type: Date, required: true, default: () => new Date() })
  createdAt!: Date;
}

@Schema({ timestamps: true, collection: "sura_policy_issuances" })
export class SuraPolicyIssuance {
  @Prop({ required: true, index: true })
  userId!: string;

  @Prop({ required: true, index: true })
  quoteId!: string;

  @Prop({ type: String, default: null, index: true })
  motorcycleId!: string | null;

  /**
   * Unique SURA quote tariff identifier (`tarifa[].idCotizacion`) passed as
   * `numeroCotizacion` to `POST /expedir` and `GET /expedicion/consulta/{numeroCotizacion}`.
   * Unique index prevents duplicate policy issuance at DB level (NIST PR.IR-01).
   */
  @Prop({ required: true, unique: true, trim: true })
  numeroCotizacion!: string;

  @Prop({
    type: String,
    required: true,
    enum: ["individual", "convenio", "colectiva"],
    default: "individual",
  })
  modality!: SuraModality;

  @Prop({
    type: String,
    required: true,
    enum: ["lab", "production"],
    default: "lab",
  })
  environment!: SuraEnvironment;

  @Prop({ required: true })
  planCode!: string;

  @Prop({ required: true })
  planName!: string;

  @Prop({ type: String, default: null })
  paymentPlanDescription!: string | null;

  @Prop({ required: true, default: 0 })
  totalPremium!: number;

  @Prop({ type: String, default: null, uppercase: true, trim: true })
  platePreview!: string | null;

  @Prop({ type: String, default: null })
  vehicleSummary!: string | null;

  @Prop({
    type: String,
    required: true,
    enum: [
      "issuing",
      "submitted",
      "in_evaluation",
      "impediments",
      "issued",
      "rejected",
      "expired",
      "error",
    ],
    default: "issuing",
    index: true,
  })
  status!: SuraIssuanceStatus;

  @Prop({ type: String, default: null })
  suraEstado!: string | null;

  @Prop({ type: String, default: null })
  suraMessage!: string | null;

  @Prop({ type: String, default: null })
  numeroJob!: string | null;

  @Prop({ type: String, default: null })
  policyNumber!: string | null;

  @Prop({ type: [String], default: [] })
  impedimentos!: string[];

  @Prop({ type: Date, default: null })
  policyStartDate!: Date | null;

  @Prop({ type: Date, default: null })
  policyEndDate!: Date | null;

  /**
   * AES-256-GCM encrypted envelope (`enc:v1:...`) for `{ placa, chasis, motor, tieneRemolque, transportaCombustible }`.
   */
  @Prop({ type: String, default: null })
  vehiclePiiEncrypted!: string | null;

  /**
   * AES-256-GCM encrypted envelope (`enc:v1:...`) for `{ tomadores, asegurados, beneficiarios }`.
   */
  @Prop({ type: String, default: null })
  partiesPiiEncrypted!: string | null;

  @Prop({ type: String, default: null })
  workflowId!: string | null;

  @Prop({ default: 0 })
  pollAttempts!: number;

  @Prop({ type: Date, default: null })
  lastPolledAt!: Date | null;

  @Prop({ type: Date, default: null })
  garageSyncedAt!: Date | null;

  @Prop({ type: String, default: null, index: true })
  assignedGestorId!: string | null;

  @Prop({ type: [SuraInternalNote], default: [] })
  internalNotes!: SuraInternalNote[];

  @Prop({ type: [SuraIssuanceStatusEvent], default: [] })
  statusHistory!: SuraIssuanceStatusEvent[];

  createdAt?: Date;
  updatedAt?: Date;
}

export const SuraPolicyIssuanceSchema =
  SchemaFactory.createForClass(SuraPolicyIssuance);

SuraPolicyIssuanceSchema.index({ userId: 1, createdAt: -1 });
SuraPolicyIssuanceSchema.index({ status: 1, lastPolledAt: 1 });
SuraPolicyIssuanceSchema.index({ assignedGestorId: 1, status: 1 });
SuraPolicyIssuanceSchema.index(
  { quoteId: 1 },
  {
    unique: true,
    partialFilterExpression: {
      status: { $nin: ["rejected", "expired", "error"] },
    },
  },
);

SuraPolicyIssuanceSchema.set("toJSON", {
  transform: (_doc, ret) => {
    const obj = ret as unknown as Record<string, unknown>;
    delete obj["vehiclePiiEncrypted"];
    delete obj["partiesPiiEncrypted"];
    return obj;
  },
});
