import { Prop, Schema, SchemaFactory } from "@nestjs/mongoose";
import { Document } from "mongoose";

export type EventDocument = Event & Document;

export enum EventCategory {
  RUTAS_RODADAS = "rutas-rodadas",
  BENEFICOS_SOCIALES = "beneficos-sociales",
  CAPACITACION_SEGURIDAD = "capacitacion-seguridad",
  DEPORTIVOS_COMPETENCIA = "deportivos-competencia",
  ENCUENTROS_CONCENTRACIONES = "encuentros-concentraciones",
  EXHIBICIONES_FERIAS = "exhibiciones-ferias",
  TEMATICAS_CONMEMORATIVAS = "tematicas-conmemorativas",
  // Compatibilidad hacia atrás
  RODADA = "rodada",
  RALLY = "rally",
  TALLER = "taller",
  GALA = "gala",
  TRACK_DAY = "track-day",
  ACADEMIA = "academia",
  EXCLUSIVO = "exclusivo",
}

export enum EventStatus {
  DRAFT = "draft",
  PUBLISHED = "published",
  CANCELLED = "cancelled",
  COMPLETED = "completed",
}

export interface ItineraryActivity {
  time: string;
  title: string;
  description: string;
}

export interface ItineraryDay {
  dayNumber: number;
  date: string;
  title?: string;
  activities: ItineraryActivity[];
}

@Schema({ timestamps: true })
export class Event {
  @Prop({ required: true, unique: true, index: true })
  slug!: string;

  @Prop({ required: true })
  title!: string;

  @Prop({ required: true })
  subtitle!: string;

  @Prop({ required: true })
  date!: Date;

  @Prop({ type: Date, default: null })
  endDate!: Date | null;

  @Prop({ required: true })
  location!: string;

  @Prop({ type: String, default: null })
  meetingPoint!: string | null;

  @Prop({ type: String, default: null })
  meetingTime!: string | null;

  @Prop({ type: String, default: null })
  departureTime!: string | null;

  @Prop({
    required: true,
    enum: Object.values(EventCategory),
    default: EventCategory.RUTAS_RODADAS,
  })
  category!: string;

  @Prop({ type: String, default: null })
  subcategory!: string | null;

  @Prop({ type: String, default: null })
  tag!: string | null;

  @Prop({ type: String, default: null })
  icon!: string | null;

  @Prop({ type: String, default: null })
  difficulty!: string | null;

  @Prop({ type: String, default: null })
  duration!: string | null;

  @Prop({ type: String, default: null })
  description!: string | null;

  @Prop({ type: String, default: null })
  heroImage!: string | null;

  @Prop({ type: String, default: null })
  heroImageAvif!: string | null;

  @Prop({ default: true })
  membersFree!: boolean;

  @Prop({ type: Number, default: null })
  nonMemberPrice!: number | null;

  @Prop({ type: Number, default: null })
  memberPrice!: number | null;

  @Prop({ type: Number, default: null })
  memberDiscountPercent!: number | null;

  @Prop({ type: Number, default: null })
  companionPrice!: number | null;

  @Prop({ type: Number, default: null })
  maxCapacity!: number | null;

  @Prop({ type: Number, default: 0 })
  registeredCount!: number;

  @Prop({
    required: true,
    enum: Object.values(EventStatus),
    default: EventStatus.PUBLISHED,
  })
  status!: EventStatus;

  @Prop({ default: false })
  featured!: boolean;

  @Prop({ type: [String], default: [] })
  featuresIncluded!: string[];

  /**
   * Detalles y beneficios específicos por audiencia.
   * `memberDetails`/`memberFeatures`: información para miembros y administradores.
   * `paidUserDetails`/`paidUserFeatures`: información para usuarios no-miembros que pagan (modo `managed`).
   * `autogestionadoDetails`/`autogestionadoFeatures`: información para usuarios que se registran en modo `self-managed` (autogestionado).
   * El campo `description` y `featuresIncluded` originales se mantienen como fallback para eventos creados antes de esta segmentación.
   */
  @Prop({ type: String, default: null })
  memberDetails!: string | null;

  @Prop({ type: [String], default: [] })
  memberFeatures!: string[];

  @Prop({ type: String, default: null })
  paidUserDetails!: string | null;

  @Prop({ type: [String], default: [] })
  paidUserFeatures!: string[];

  @Prop({ type: String, default: null })
  autogestionadoDetails!: string | null;

  @Prop({ type: [String], default: [] })
  autogestionadoFeatures!: string[];

  @Prop({ type: Object, default: {} })
  metadata!: Record<string, unknown>;

  @Prop({ type: Object, default: null })
  routeData!: Record<string, unknown> | null;

  @Prop({ type: Array, default: [] })
  itinerary!: ItineraryDay[];

  @Prop({ type: String, default: null, index: true })
  coordinatorId?: string | null;

  @Prop({ type: String, default: null })
  coordinatorName?: string | null;

  @Prop({ type: String, default: null })
  coordinatorEmail?: string | null;

  @Prop({ type: String, default: null, index: true })
  branchId?: string | null;

  @Prop({ type: String, default: null })
  branchName?: string | null;

  @Prop({ type: String, default: null })
  alegraItemId?: string | null;

  @Prop({ type: String, default: null })
  alegraWarehouseId?: string | null;

  @Prop({ default: true })
  alegraSyncEnabled?: boolean;

  @Prop({ type: String, default: "UNLINKED" })
  alegraSyncStatus?: string;

  @Prop({ type: Date, default: null })
  alegraLastSyncedAt?: Date | null;

  @Prop({ type: String, default: null })
  alegraLastSyncError?: string | null;

  @Prop({ type: Number, default: 0 })
  posSoldCount?: number;
}

export const EventSchema = SchemaFactory.createForClass(Event);

EventSchema.index({ date: 1, status: 1 });
EventSchema.index({ category: 1, status: 1 });
EventSchema.index({ featured: 1, status: 1 });
EventSchema.index({ alegraItemId: 1 }, { sparse: true });
