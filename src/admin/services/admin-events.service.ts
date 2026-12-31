import {
  Injectable,
  Logger,
  NotFoundException,
  ConflictException,
  BadRequestException,
  Optional,
} from "@nestjs/common";
import { InjectModel } from "@nestjs/mongoose";
import { Model } from "mongoose";
import { KvCacheService } from "../../kv/kv-cache.service";
import { InventorySyncService } from "../../inventory/inventory-sync.service";
import {
  Event,
  EventDocument,
  EventStatus,
} from "../../events/schemas/event.schema";
import {
  EventRegistration,
  EventRegistrationDocument,
} from "../../events/schemas/event-registration.schema";
import { CreateEventDto } from "../dto/create-event.dto";
import { UpdateEventDto } from "../dto/update-event.dto";
import {
  clampEventsPagination,
  sanitizeRegistrationsForActor,
  invalidateEventCacheHelper,
  executeAdminConfirmRegistration,
  executeAdminCancelRegistration,
} from "./admin-events.helpers";
import {
  buildEventCreatePayload,
  buildEventUpdateFields,
  maybeSyncEventToAlegra,
  restockCancelledEventInAlegra,
} from "./admin-events-sync.helpers";
import { ensureString } from "../../common/utils/sanitize-query.util";
import { sanitizeForLog } from "../../common/utils/log-redact.util";

@Injectable()
export class AdminEventsService {
  private readonly logger = new Logger(AdminEventsService.name);

  constructor(
    @InjectModel(Event.name)
    private readonly eventModel: Model<EventDocument>,
    @InjectModel(EventRegistration.name)
    private readonly registrationModel: Model<EventRegistrationDocument>,
    private readonly kvCache: KvCacheService,
    @Optional() private readonly inventorySyncService?: InventorySyncService,
  ) {}

  async listEvents(filters: {
    status?: string;
    category?: string;
    limit?: number;
    page?: number;
  }) {
    const filter: Record<string, unknown> = {};
    const status = ensureString(filters.status);
    const category = ensureString(filters.category);
    if (status) filter.status = status;
    if (category) filter.category = category;

    const { limit, page, skip } = clampEventsPagination(
      filters.limit,
      filters.page,
    );

    const [items, total] = await Promise.all([
      this.eventModel
        .find(filter)
        .select("-autogestionadoDetails -autogestionadoFeatures")
        .sort({ date: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      this.eventModel.countDocuments(filter),
    ]);

    return {
      items,
      total,
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    };
  }

  async getEvent(slug: string): Promise<EventDocument> {
    const event = await this.eventModel
      .findOne({ slug })
      .select("-autogestionadoDetails -autogestionadoFeatures")
      .lean();
    if (!event) {
      throw new NotFoundException("Evento no encontrado");
    }
    return event;
  }

  async createEvent(dto: CreateEventDto, actorId = ""): Promise<EventDocument> {
    const existing = await this.eventModel.findOne({ slug: dto.slug });
    if (existing) {
      throw new ConflictException("Ya existe un evento con ese slug");
    }

    const created = await this.eventModel.create(buildEventCreatePayload(dto));

    this.logger.log(
      `Event created: slug=${sanitizeForLog(dto.slug)} actor=${sanitizeForLog(actorId || "unknown")}`,
    );
    await maybeSyncEventToAlegra(
      dto.slug,
      dto.alegraSyncEnabled,
      this.inventorySyncService,
    );
    await invalidateEventCacheHelper(this.kvCache);
    return (
      (await this.eventModel.findOne({ slug: dto.slug }).lean()) ?? created
    );
  }

  async updateEvent(
    slug: string,
    dto: UpdateEventDto,
    actorId = "",
  ): Promise<EventDocument> {
    const event = await this.eventModel.findOne({ slug });
    if (!event) {
      throw new NotFoundException("Evento no encontrado");
    }

    const occupied = (event.registeredCount ?? 0) + (event.posSoldCount ?? 0);
    if (
      dto.maxCapacity !== undefined &&
      dto.maxCapacity > 0 &&
      dto.maxCapacity < occupied
    ) {
      throw new BadRequestException(
        `No puedes reducir el aforo máximo por debajo de los cupos ocupados (${occupied}).`,
      );
    }

    const updated = await this.eventModel.findOneAndUpdate(
      { slug },
      { $set: buildEventUpdateFields(dto) },
      { returnDocument: "after" },
    );

    this.logger.log(
      `Event updated: slug=${sanitizeForLog(slug)} actor=${sanitizeForLog(actorId || "unknown")}`,
    );
    await maybeSyncEventToAlegra(
      slug,
      dto.alegraSyncEnabled,
      this.inventorySyncService,
    );
    await invalidateEventCacheHelper(this.kvCache, slug);
    return (
      ((await this.eventModel.findOne({ slug }).lean()) as EventDocument) ??
      (updated as EventDocument)
    );
  }

  async deleteEvent(slug: string, actorId = ""): Promise<{ message: string }> {
    const registrationsCount = await this.registrationModel.countDocuments({
      eventSlug: slug,
    });
    if (registrationsCount > 0) {
      throw new BadRequestException(
        `No se puede eliminar: existen ${registrationsCount} registros asociados. Usa cancelar.`,
      );
    }

    const result = await this.eventModel.deleteOne({ slug });
    if (result.deletedCount === 0) {
      throw new NotFoundException("Evento no encontrado");
    }
    this.logger.log(
      `Event deleted: slug=${sanitizeForLog(slug)} actor=${sanitizeForLog(actorId || "unknown")}`,
    );
    await invalidateEventCacheHelper(this.kvCache, slug);
    return { message: "Evento eliminado exitosamente" };
  }

  async setStatus(
    slug: string,
    status: EventStatus,
    actorId = "",
  ): Promise<EventDocument> {
    const event = await this.eventModel.findOneAndUpdate(
      { slug },
      { $set: { status } },
      { returnDocument: "after" },
    );
    if (!event) {
      throw new NotFoundException("Evento no encontrado");
    }
    this.logger.log(
      `Event status set: slug=${sanitizeForLog(slug)} status=${status} actor=${sanitizeForLog(actorId || "unknown")}`,
    );
    await maybeSyncEventToAlegra(slug, true, this.inventorySyncService);
    await invalidateEventCacheHelper(this.kvCache, slug);
    return event;
  }

  async listRegistrations(
    eventSlug: string,
    filters: {
      status?: string;
      limit?: number;
      page?: number;
      actorRole?: string;
    },
  ) {
    const event = await this.eventModel.findOne({ slug: eventSlug }).lean();
    if (!event) {
      throw new NotFoundException("Evento no encontrado");
    }

    const filter: Record<string, unknown> = { eventSlug };
    const status = ensureString(filters.status);
    if (status) filter.status = status;

    const { limit, page, skip } = clampEventsPagination(
      filters.limit,
      filters.page,
    );

    const [items, total] = await Promise.all([
      this.registrationModel
        .find(filter)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      this.registrationModel.countDocuments(filter),
    ]);

    return {
      event: {
        slug: event.slug,
        title: event.title,
        date: event.date,
        registeredCount: event.registeredCount,
        maxCapacity: event.maxCapacity,
      },
      registrations: sanitizeRegistrationsForActor(items, filters.actorRole),
      total,
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    };
  }

  async adminConfirmRegistration(
    registrationId: string,
    actorId = "",
    actorRole = "",
  ) {
    return executeAdminConfirmRegistration(
      this.registrationModel,
      this.eventModel,
      registrationId,
      this.logger,
      actorId,
      actorRole,
    );
  }

  async adminCancelRegistration(registrationId: string, actorId = "") {
    const { registration: cancelled, hadAlegraStockSynced } =
      await executeAdminCancelRegistration(
        this.registrationModel,
        this.eventModel,
        registrationId,
        this.logger,
        actorId,
      );
    await invalidateEventCacheHelper(this.kvCache, cancelled.eventSlug);

    await restockCancelledEventInAlegra(
      this.eventModel,
      this.inventorySyncService,
      {
        eventSlug: cancelled.eventSlug,
        seatCount: cancelled.seatCount,
        registrationId,
        hadAlegraStockSynced,
      },
    );
    return cancelled;
  }
}
