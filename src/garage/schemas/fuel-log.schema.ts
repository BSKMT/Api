import { Prop, Schema, SchemaFactory } from "@nestjs/mongoose";
import { Document } from "mongoose";

export type FuelLogDocument = FuelLog & Document;

export enum FuelType {
  CORRIENTE = "corriente",
  EXTRA = "extra",
  MEZCLA = "mezcla",
  ELECTRICA = "electrica",
}

export enum RidingCondition {
  CITY_TRAFFIC = "city_traffic",
  HIGHWAY = "highway",
  MIXED = "mixed",
  MOUNTAIN = "mountain",
}

export enum RiderLoadType {
  SOLO = "solo",
  PASSENGER = "passenger",
  LUGGAGE = "luggage",
  PASSENGER_LUGGAGE = "passenger_luggage",
}

@Schema({ timestamps: true, collection: "garage_fuel_logs" })
export class FuelLog {
  @Prop({ required: true, index: true })
  userId!: string;

  @Prop({ required: true, index: true })
  motorcycleId!: string;

  @Prop({ required: true, default: () => new Date() })
  date!: Date;

  @Prop({ required: true })
  odometerKm!: number;

  @Prop({ type: Number, default: null })
  tripKm!: number | null;

  @Prop({
    required: true,
    enum: Object.values(FuelType),
    default: FuelType.CORRIENTE,
  })
  fuelType!: FuelType;

  @Prop({ required: true })
  gallons!: number;

  @Prop({ required: true })
  pricePerGallonCop!: number;

  @Prop({ required: true })
  totalCostCop!: number;

  @Prop({ required: true, default: true })
  isFullTank!: boolean;

  @Prop({ type: String, default: "Otra", trim: true })
  stationBrand!: string;

  @Prop({ type: String, default: null, trim: true })
  stationName!: string | null;

  @Prop({ type: String, default: null, trim: true })
  municipality!: string | null;

  @Prop({ type: String, default: null, trim: true })
  department!: string | null;

  @Prop({ type: Number, default: null })
  lat!: number | null;

  @Prop({ type: Number, default: null })
  lng!: number | null;

  @Prop({
    required: true,
    enum: Object.values(RidingCondition),
    default: RidingCondition.MIXED,
  })
  ridingCondition!: RidingCondition;

  @Prop({
    required: true,
    enum: Object.values(RiderLoadType),
    default: RiderLoadType.SOLO,
  })
  loadType!: RiderLoadType;

  @Prop({ default: false })
  usedAdditive!: boolean;

  @Prop({ type: String, default: "", trim: true })
  notes!: string;
}

export const FuelLogSchema = SchemaFactory.createForClass(FuelLog);

FuelLogSchema.index({ userId: 1, motorcycleId: 1, date: -1 });
FuelLogSchema.index({ userId: 1, motorcycleId: 1, odometerKm: -1 });
