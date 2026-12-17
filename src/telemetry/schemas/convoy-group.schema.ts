import { Prop, Schema, SchemaFactory } from "@nestjs/mongoose";
import { Document } from "mongoose";

export type ConvoyGroupDocument = ConvoyGroup & Document;

export type ConvoyMemberRole = "leader" | "sweeper" | "rider";

export interface ConvoyMemberEntry {
  userId: string;
  betterAuthId: string;
  displayName: string;
  role: ConvoyMemberRole;
  motorcycleName: string;
  plate?: string | null;
  joinedAt: Date;
  pinned: boolean;
  isAnonymous: boolean;
}

export interface ConvoyLivePosition {
  userId: string;
  displayName: string;
  role: ConvoyMemberRole;
  motorcycleName: string;
  lat: number;
  lng: number;
  speedKmh: number;
  bearing: number;
  leanAngleDeg: number;
  isTalking: boolean;
  isSos: boolean;
  isAnonymous: boolean;
  updatedAt: Date;
}

@Schema({ timestamps: true, collection: "convoy_groups" })
export class ConvoyGroup {
  @Prop({ required: true, unique: true, uppercase: true, trim: true })
  code!: string;

  @Prop({ required: true, trim: true, maxlength: 100 })
  name!: string;

  @Prop({ type: String, default: "", trim: true, maxlength: 240 })
  description!: string;

  @Prop({ required: true, index: true })
  leaderUserId!: string;

  @Prop({ type: String, default: null, trim: true, index: true })
  eventSlug!: string | null;

  @Prop({ default: true, index: true })
  isActive!: boolean;

  @Prop({ type: [Object], default: [] })
  members!: ConvoyMemberEntry[];

  @Prop({ type: [Object], default: [] })
  livePositions!: ConvoyLivePosition[];

  @Prop({ type: Date, default: () => new Date(), index: true })
  lastActivityAt!: Date;
}

export const ConvoyGroupSchema = SchemaFactory.createForClass(ConvoyGroup);

ConvoyGroupSchema.index({ "members.userId": 1, isActive: 1 });
ConvoyGroupSchema.index({ lastActivityAt: -1 });
