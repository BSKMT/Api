import { Prop, Schema, SchemaFactory } from "@nestjs/mongoose";
import { Document } from "mongoose";

export type RiderSavedPlaceDocument = RiderSavedPlace & Document;

export enum SavedPlaceCategory {
  HOME = "home",
  WORK = "work",
  FAVORITE = "favorite",
  MIRADOR = "mirador",
  WORKSHOP = "workshop",
  FUEL = "fuel",
  CUSTOM = "custom",
}

@Schema({ timestamps: true, collection: "rider_saved_places" })
export class RiderSavedPlace {
  @Prop({ required: true, index: true })
  userId!: string;

  @Prop({ required: true, trim: true })
  clientId!: string;

  @Prop({ required: true, trim: true, maxlength: 120 })
  name!: string;

  @Prop({ type: String, default: "", trim: true, maxlength: 240 })
  address!: string;

  @Prop({
    required: true,
    enum: Object.values(SavedPlaceCategory),
    default: SavedPlaceCategory.FAVORITE,
  })
  category!: SavedPlaceCategory;

  @Prop({ required: true })
  lat!: number;

  @Prop({ required: true })
  lng!: number;

  @Prop({
    type: {
      type: String,
      enum: ["Point"],
      default: "Point",
    },
    coordinates: {
      type: [Number],
      required: true,
    },
  })
  location!: {
    type: "Point";
    coordinates: [number, number];
  };

  @Prop({ default: 1 })
  visitCount!: number;

  @Prop({ type: Date, default: () => new Date() })
  lastVisitedAt!: Date;

  @Prop({ type: String, default: null, maxlength: 240 })
  notes!: string | null;
}

export const RiderSavedPlaceSchema =
  SchemaFactory.createForClass(RiderSavedPlace);

RiderSavedPlaceSchema.index({ userId: 1, clientId: 1 }, { unique: true });
RiderSavedPlaceSchema.index({ location: "2dsphere" });
