import { Prop, Schema, SchemaFactory } from "@nestjs/mongoose";
import { Document } from "mongoose";
import type { SuraEnvironment, SuraModality } from "../sura.types";

export type SuraIntegrationConfigDocument = SuraIntegrationConfig & Document;

@Schema({ _id: false })
export class SuraProducerConfig {
  @Prop({ type: String, default: "", trim: true })
  cdAsesor!: string;

  @Prop({ type: String, default: "", trim: true })
  cdOficina!: string;

  @Prop({ type: String, default: null, trim: true })
  dni!: string | null;

  @Prop({ type: String, default: null, trim: true })
  cdOrganizacion!: string | null;

  @Prop({ type: String, default: null, trim: true })
  cdCanal!: string | null;
}

/**
 * SuraIntegrationConfig — Singleton configuration governed strictly by SUPERADMIN (`New-BSKMT`).
 * NEVER stores SURA API keys (`x-apikey` lives exclusively in Vercel Encrypted Secrets).
 * NIST CSF 2.0: GV.RM-03, PR.AA-05, PR.DS-01.
 */
@Schema({ timestamps: true, collection: "sura_integration_configs" })
export class SuraIntegrationConfig {
  @Prop({ required: true, unique: true, default: "default" })
  configKey!: string;

  @Prop({ required: true, default: false })
  enabled!: boolean;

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
    enum: ["individual", "convenio", "colectiva"],
    default: "individual",
  })
  activeModality!: SuraModality;

  @Prop({
    type: [String],
    default: ["individual"],
  })
  allowedModalities!: SuraModality[];

  @Prop({ type: SuraProducerConfig, required: true, default: () => ({}) })
  producer!: SuraProducerConfig;

  @Prop({ type: String, default: null, trim: true })
  agreementPolicyNumber!: string | null;

  @Prop({ type: String, default: null, trim: true })
  collectiveMasterPolicyNumber!: string | null;

  /**
   * AES-256-GCM encrypted envelope (`enc:v1:...`) for master policyholder details
   * used when `modality === "colectiva"`.
   */
  @Prop({ type: String, default: null })
  collectiveMasterHolderEncrypted!: string | null;

  @Prop({ required: true, default: 15, min: 1, max: 60 })
  quoteValidityDays!: number;

  @Prop({ required: true, default: 10, min: 1, max: 50 })
  maxQuotesPerUserPerDay!: number;

  @Prop({ type: String, default: "#888", trim: true })
  suraAssistancePhone!: string;

  @Prop({ type: String, default: null })
  updatedBy!: string | null;

  createdAt?: Date;
  updatedAt?: Date;
}

export const SuraIntegrationConfigSchema = SchemaFactory.createForClass(
  SuraIntegrationConfig,
);

SuraIntegrationConfigSchema.set("toJSON", {
  transform: (_doc, ret) => {
    const obj = ret as unknown as Record<string, unknown>;
    delete obj["collectiveMasterHolderEncrypted"];
    return obj;
  },
});
