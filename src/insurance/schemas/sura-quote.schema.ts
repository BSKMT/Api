import { Prop, Schema, SchemaFactory } from "@nestjs/mongoose";
import { Document } from "mongoose";
import type {
  NormalizedSuraPlan,
  SuraEnvironment,
  SuraModality,
  SuraQuoteStatus,
} from "../sura.types";

export type SuraQuoteDocument = SuraQuote & Document;

@Schema({ _id: false })
export class SuraQuoteVehicleSnapshot {
  @Prop({ type: String, default: null, uppercase: true, trim: true })
  plate!: string | null;

  @Prop({ type: String, default: null, trim: true })
  fasecoldaCode!: string | null;

  @Prop({ type: String, default: null, trim: true })
  modelYear!: string | null;

  @Prop({ required: true, trim: true })
  circulationCityCode!: string;

  @Prop({ type: String, default: null, trim: true })
  circulationCityName!: string | null;

  @Prop({ default: false })
  isZeroKm!: boolean;

  @Prop({ default: false })
  isArmored!: boolean;

  @Prop({ default: false })
  hasThermoKing!: boolean;

  @Prop({ default: false })
  hasVehicularGas!: boolean;

  @Prop({ default: 0 })
  accessoriesValue!: number;

  @Prop({ default: 0 })
  specialAccessoriesValue!: number;

  @Prop({ type: String, default: null })
  brand!: string | null;

  @Prop({ type: String, default: null })
  line!: string | null;

  @Prop({ type: String, default: null })
  vehicleClass!: string | null;

  @Prop({ type: Number, default: null })
  insuredValue!: number | null;
}

@Schema({ timestamps: true, collection: "sura_quotes" })
export class SuraQuote {
  @Prop({ required: true, index: true })
  userId!: string;

  @Prop({ type: String, default: null, index: true })
  motorcycleId!: string | null;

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

  @Prop({
    type: String,
    required: true,
    enum: ["quoted", "partially_quoted", "business_error", "expired", "issued"],
    default: "quoted",
  })
  status!: SuraQuoteStatus;

  @Prop({ type: String, default: null, index: true })
  suraRequestId!: string | null;

  @Prop({ type: SuraQuoteVehicleSnapshot, required: true })
  vehicleSnapshot!: SuraQuoteVehicleSnapshot;

  /**
   * AES-256-GCM encrypted envelope (`enc:v1:...`) storing insured contact PII
   * sent to SURA (`tipoIdentificacion`, `numeroIdentificacion`, names, birthDate, phone, email).
   * NIST CSF 2.0 PR.DS-01 / Ley 1581 de 2012.
   */
  @Prop({ type: String, default: null })
  insuredPiiEncrypted!: string | null;

  @Prop({ type: [Object], default: [] })
  plans!: NormalizedSuraPlan[];

  @Prop({ type: [String], default: [] })
  businessMessages!: string[];

  @Prop({ type: Date, required: true, index: true })
  expiresAt!: Date;

  @Prop({ type: String, default: null })
  issuedIssuanceId!: string | null;

  createdAt?: Date;
  updatedAt?: Date;
}

export const SuraQuoteSchema = SchemaFactory.createForClass(SuraQuote);

SuraQuoteSchema.index({ userId: 1, createdAt: -1 });
SuraQuoteSchema.index({ "plans.tariffs.idCotizacion": 1 });
SuraQuoteSchema.index({ "vehicleSnapshot.plate": 1, createdAt: -1 });
SuraQuoteSchema.index({ modality: 1, status: 1, createdAt: -1 });

SuraQuoteSchema.set("toJSON", {
  transform: (_doc, ret) => {
    const obj = ret as unknown as Record<string, unknown>;
    delete obj["insuredPiiEncrypted"];
    return obj;
  },
});
