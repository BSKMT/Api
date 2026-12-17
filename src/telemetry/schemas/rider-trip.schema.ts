import { Prop, Schema, SchemaFactory } from "@nestjs/mongoose";
import { Document } from "mongoose";

export type RiderTripDocument = RiderTrip & Document;

export enum TripTransportMode {
  MOTORCYCLE = "MOTORCYCLE",
  CAR = "CAR",
  BUS = "BUS",
  OTHER = "OTHER",
}

export interface TripSpeedBands {
  urbanSec: number; // 0 - 40 km/h
  cruiseSec: number; // 40 - 80 km/h
  highwaySec: number; // 80 - 120 km/h
  fastSec: number; // > 120 km/h
}

export interface CompactTripPoint {
  ts: number;
  lat: number;
  lng: number;
  alt: number;
  spd: number;
  lean: number;
  pitch: number;
  g: number;
  brg: number;
}

@Schema({ timestamps: true, collection: "rider_trips" })
export class RiderTrip {
  @Prop({ required: true, index: true })
  userId!: string;

  @Prop({ required: true, trim: true })
  clientRideId!: string;

  @Prop({ type: String, default: null, trim: true })
  motorcycleId!: string | null;

  @Prop({ type: String, default: null, trim: true })
  motorcycleLabel!: string | null;

  @Prop({
    required: true,
    enum: Object.values(TripTransportMode),
    default: TripTransportMode.MOTORCYCLE,
    index: true,
  })
  transportMode!: TripTransportMode;

  @Prop({ required: true, trim: true, maxlength: 160 })
  title!: string;

  @Prop({ type: String, default: null, trim: true, maxlength: 160 })
  originLabel!: string | null;

  @Prop({ type: String, default: null, trim: true, maxlength: 160 })
  destinationLabel!: string | null;

  @Prop({ required: true, index: true })
  startTimeMillis!: number;

  @Prop({ required: true })
  endTimeMillis!: number;

  @Prop({ required: true, default: 0 })
  distanceMeters!: number;

  @Prop({ required: true, default: 0 })
  durationSeconds!: number;

  @Prop({ required: true, default: 0 })
  movingDurationSeconds!: number;

  @Prop({ required: true, default: 0 })
  maxSpeedKmh!: number;

  @Prop({ required: true, default: 0 })
  avgSpeedKmh!: number;

  @Prop({ required: true, default: 0 })
  maxLeanAngleDeg!: number;

  @Prop({ required: true, default: 0 })
  maxLeanLeftDeg!: number;

  @Prop({ required: true, default: 0 })
  maxLeanRightDeg!: number;

  @Prop({ required: true, default: 1.0 })
  maxGForce!: number;

  @Prop({ required: true, default: 0 })
  elevationGainMeters!: number;

  @Prop({ required: true, default: 85 })
  smoothnessScore!: number;

  @Prop({
    type: Object,
    default: () => ({
      urbanSec: 0,
      cruiseSec: 0,
      highwaySec: 0,
      fastSec: 0,
    }),
  })
  speedBands!: TripSpeedBands;

  /** Douglas-Peucker simplified polyline (Google precision-5 format) for instant Roam Maps rendering */
  @Prop({ type: String, default: "" })
  encodedPolyline!: string;

  /** GeoJSON LineString ([lng, lat][]) for native MongoDB Atlas 2dsphere geospatial queries */
  @Prop({
    type: {
      type: String,
      enum: ["LineString"],
    },
    coordinates: {
      type: [[Number]],
    },
  })
  geojsonRoute?: {
    type: "LineString";
    coordinates: [number, number][];
  };

  /** Downsampled compact telemetry points (max 1,500) for cross-device Chronos replay & heatmap */
  @Prop({ type: [Object], default: [] })
  pointsSample!: CompactTripPoint[];

  @Prop({ default: false })
  isAutoDetected!: boolean;

  @Prop({ default: false })
  odometerSynced!: boolean;

  @Prop({ type: String, default: null })
  posterUrl!: string | null;

  @Prop({ type: Date, default: null, index: true })
  deletedAt!: Date | null;
}

export const RiderTripSchema = SchemaFactory.createForClass(RiderTrip);

RiderTripSchema.index({ userId: 1, clientRideId: 1 }, { unique: true });
RiderTripSchema.index({ userId: 1, deletedAt: 1, startTimeMillis: -1 });
RiderTripSchema.index({ geojsonRoute: "2dsphere" }, { sparse: true });
