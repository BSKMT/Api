import { Model } from "mongoose";
import { InventorySyncService } from "../../inventory/inventory-sync.service";
import {
  InventoryEntityType,
  InventoryReferenceType,
} from "../../inventory/schemas/inventory-movement.schema";
import { EventDocument, EventStatus } from "../../events/schemas/event.schema";
import { CreateEventDto } from "../dto/create-event.dto";
import { UpdateEventDto } from "../dto/update-event.dto";
import { sanitizeQuery } from "../../common/utils/sanitize-query.util";

export function buildEventCreatePayload(
  dto: CreateEventDto,
): Record<string, unknown> {
  const sanitizedPayload: Record<string, unknown> = { ...dto };
  delete sanitizedPayload._id;
  if (dto.routeData) {
    sanitizedPayload.routeData = sanitizeQuery(dto.routeData);
  }
  if (dto.metadata) {
    sanitizedPayload.metadata = sanitizeQuery(dto.metadata);
  }
  const sanitizedItinerary = dto.itinerary
    ? dto.itinerary.map((item) => sanitizeQuery(item))
    : [];

  return {
    ...sanitizedPayload,
    date: new Date(dto.date),
    endDate: dto.endDate ? new Date(dto.endDate) : null,
    itinerary: sanitizedItinerary,
    status: dto.status ?? EventStatus.DRAFT,
    registeredCount: 0,
  };
}

export function buildEventUpdateFields(
  dto: UpdateEventDto,
): Record<string, unknown> {
  const update: Record<string, unknown> = { ...dto };
  delete update._id;
  delete update.slug;
  if (dto.routeData) {
    update.routeData = sanitizeQuery(dto.routeData);
  }
  if (dto.metadata) {
    update.metadata = sanitizeQuery(dto.metadata);
  }
  if (dto.date) update.date = new Date(dto.date);
  if (dto.endDate) update.endDate = new Date(dto.endDate);
  else if (dto.endDate === null || (dto.endDate as unknown) === "")
    update.endDate = null;
  else if (dto.endDate === undefined) delete update.endDate;
  if (dto.itinerary !== undefined) {
    update.itinerary = dto.itinerary.map((item) => sanitizeQuery(item));
  }
  return update;
}

export async function maybeSyncEventToAlegra(
  slug: string,
  alegraSyncEnabled: boolean | undefined,
  inventorySyncService?: InventorySyncService,
): Promise<void> {
  if (alegraSyncEnabled === false || !inventorySyncService) {
    return;
  }
  const cfg = await inventorySyncService.getSyncConfig().catch(() => null);
  if (cfg?.syncEnabled && cfg.autoSyncEventsToAlegra) {
    await inventorySyncService.syncEventToAlegra(slug).catch(() => {});
  }
}

export async function restockCancelledEventInAlegra(
  eventModel: Model<EventDocument>,
  inventorySyncService: InventorySyncService | undefined,
  params: {
    eventSlug: string;
    seatCount?: number;
    registrationId: string;
    hadAlegraStockSynced: boolean;
  },
): Promise<void> {
  if (!inventorySyncService || !params.hadAlegraStockSynced) {
    return;
  }
  const event = await eventModel.findOne({ slug: params.eventSlug }).lean();
  if (event?.alegraItemId && event.alegraSyncEnabled !== false) {
    await inventorySyncService
      .adjustAlegraItemStockDelta({
        entityType: InventoryEntityType.EVENT,
        entitySlug: event.slug,
        entityName: event.title,
        alegraItemId: event.alegraItemId,
        alegraWarehouseId: event.alegraWarehouseId ?? null,
        type: "in",
        quantity: params.seatCount ?? 1,
        referenceType: InventoryReferenceType.EVENT_REGISTRATION,
        referenceId: params.registrationId,
        notes: `Cupo liberado por cancelación administrativa (${event.slug})`,
      })
      .catch(() => {});
  }
}
