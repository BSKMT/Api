import { Logger } from "@nestjs/common";
import { Model } from "mongoose";
import { EventDocument } from "./schemas/event.schema";
import { EventRegistrationDocument } from "./schemas/event-registration.schema";
import { InventorySyncService } from "../inventory/inventory-sync.service";
import {
  InventoryEntityType,
  InventoryReferenceType,
} from "../inventory/schemas/inventory-movement.schema";
import { invalidateAllEventCaches } from "../inventory/inventory-stock.helpers";
import type { KvCacheService } from "../kv/kv-cache.service";
import type { NotificationsService } from "../notifications/notifications.service";
import type { RegisterEventDto } from "./dto/register-event.dto";
import {
  executeConfirmRegistration,
  executeRegisterForEvent,
} from "./events-registration-actions.helpers";
import { executeCancelRegistration } from "./events-sweep.helpers";
import { ensureRegistrationCheckInCode } from "./events-ticket-dispatch.helper";

export async function findAndHydrateRegistration(
  eventRegistrationModel: Model<EventRegistrationDocument>,
  userId: string,
  eventSlug: string,
): Promise<EventRegistrationDocument | null> {
  const reg = await eventRegistrationModel.findOne({ userId, eventSlug });
  if (reg && ensureRegistrationCheckInCode(reg, eventSlug, userId)) {
    await reg.save();
  }
  return reg;
}

export async function findAndHydrateUserRegistrations(
  eventRegistrationModel: Model<EventRegistrationDocument>,
  userId: string,
): Promise<EventRegistrationDocument[]> {
  const regs = await eventRegistrationModel
    .find({ userId })
    .sort({ createdAt: -1 })
    .limit(200);

  const pendingSaves = regs
    .filter((reg) => ensureRegistrationCheckInCode(reg, reg.eventSlug, userId))
    .map((reg) => reg.save());

  if (pendingSaves.length > 0) {
    await Promise.all(pendingSaves);
  }
  return regs;
}

export async function syncConfirmedEventRegistrationToAlegra(params: {
  eventModel: Model<EventDocument>;
  eventRegistrationModel: Model<EventRegistrationDocument>;
  inventorySyncService: InventorySyncService | undefined;
  registration: EventRegistrationDocument;
  eventSlug: string;
  quantity: number;
  notesPrefix: string;
}): Promise<void> {
  const {
    eventModel,
    eventRegistrationModel,
    inventorySyncService,
    registration,
    eventSlug,
    quantity,
    notesPrefix,
  } = params;
  if (!inventorySyncService || registration.alegraStockSynced) return;

  const event = await eventModel.findOne({ slug: eventSlug }).lean();
  if (!event?.alegraItemId || event.alegraSyncEnabled === false) return;

  const adjId = await inventorySyncService
    .adjustAlegraItemStockDelta({
      entityType: InventoryEntityType.EVENT,
      entitySlug: event.slug,
      entityName: event.title,
      alegraItemId: event.alegraItemId,
      alegraWarehouseId: event.alegraWarehouseId ?? null,
      type: "out",
      quantity,
      referenceType: InventoryReferenceType.EVENT_REGISTRATION,
      referenceId: String(registration._id),
      notes: `${notesPrefix} ${event.slug}`,
    })
    .catch(() => null);

  if (adjId) {
    await eventRegistrationModel.updateOne(
      { _id: registration._id },
      { $set: { alegraStockSynced: true, alegraAdjustmentId: adjId } },
    );
  }
}

export async function restockCancelledEventRegistrationInAlegra(params: {
  eventModel: Model<EventDocument>;
  inventorySyncService: InventorySyncService | undefined;
  eventSlug: string;
  userId: string;
  seatCount: number;
  hadAlegraStockSynced: boolean;
}): Promise<void> {
  const {
    eventModel,
    inventorySyncService,
    eventSlug,
    userId,
    seatCount,
    hadAlegraStockSynced,
  } = params;
  if (!inventorySyncService || !hadAlegraStockSynced) return;

  const event = await eventModel.findOne({ slug: eventSlug }).lean();
  if (!event?.alegraItemId || event.alegraSyncEnabled === false) return;

  await inventorySyncService
    .adjustAlegraItemStockDelta({
      entityType: InventoryEntityType.EVENT,
      entitySlug: event.slug,
      entityName: event.title,
      alegraItemId: event.alegraItemId,
      alegraWarehouseId: event.alegraWarehouseId ?? null,
      type: "in",
      quantity: seatCount,
      referenceType: InventoryReferenceType.EVENT_REGISTRATION,
      referenceId: `${eventSlug}:${userId}`,
      notes: `Cupo liberado por cancelación de inscripción (${event.slug})`,
    })
    .catch(() => {});
}

export async function orchestrateEventRegistration(params: {
  eventModel: Model<EventDocument>;
  eventRegistrationModel: Model<EventRegistrationDocument>;
  kvCache: KvCacheService;
  inventorySyncService: InventorySyncService | undefined;
  logger: Logger;
  userId: string;
  dto: RegisterEventDto;
  membershipLevel: string | null;
  dispatchTicket: (reg: EventRegistrationDocument, slug: string) => void;
}): Promise<EventRegistrationDocument> {
  const {
    eventModel,
    eventRegistrationModel,
    kvCache,
    inventorySyncService,
    logger,
    userId,
    dto,
    membershipLevel,
    dispatchTicket,
  } = params;
  const seatsRequested = dto.attendanceMode === "with-companion" ? 2 : 1;
  if (inventorySyncService) {
    await inventorySyncService.verifyLiveEventCapacity(
      dto.eventSlug,
      seatsRequested,
    );
  }
  const registration = await executeRegisterForEvent(
    eventModel,
    eventRegistrationModel,
    userId,
    dto,
    membershipLevel,
    logger,
  );
  await invalidateAllEventCaches(kvCache, dto.eventSlug);
  if (registration.status === "CONFIRMED") {
    await syncConfirmedEventRegistrationToAlegra({
      eventModel,
      eventRegistrationModel,
      inventorySyncService,
      registration,
      eventSlug: dto.eventSlug,
      quantity: registration.seatCount ?? seatsRequested,
      notesPrefix: "Inscripción gratuita confirmada evento",
    });
  }
  dispatchTicket(registration, dto.eventSlug);
  return registration;
}

export async function orchestrateEventConfirmation(params: {
  eventModel: Model<EventDocument>;
  eventRegistrationModel: Model<EventRegistrationDocument>;
  inventorySyncService: InventorySyncService | undefined;
  logger: Logger;
  userId: string;
  eventSlug: string;
  dispatchTicket: (reg: EventRegistrationDocument, slug: string) => void;
}): Promise<EventRegistrationDocument> {
  const {
    eventModel,
    eventRegistrationModel,
    inventorySyncService,
    logger,
    userId,
    eventSlug,
    dispatchTicket,
  } = params;
  const registration = await executeConfirmRegistration(
    eventModel,
    eventRegistrationModel,
    userId,
    eventSlug,
    logger,
  );
  if (
    registration.status === "CONFIRMED" &&
    !registration.paymentConfirmed &&
    registration.membershipStatus === "active-member"
  ) {
    await syncConfirmedEventRegistrationToAlegra({
      eventModel,
      eventRegistrationModel,
      inventorySyncService,
      registration,
      eventSlug,
      quantity: registration.seatCount ?? 1,
      notesPrefix: "Confirmación gratuita evento",
    });
  }
  dispatchTicket(registration, eventSlug);
  return registration;
}

export async function orchestrateEventCancellation(params: {
  eventModel: Model<EventDocument>;
  eventRegistrationModel: Model<EventRegistrationDocument>;
  notificationsService: NotificationsService;
  kvCache: KvCacheService;
  inventorySyncService: InventorySyncService | undefined;
  logger: Logger;
  userId: string;
  eventSlug: string;
}): Promise<{ message: string }> {
  const {
    eventModel,
    eventRegistrationModel,
    notificationsService,
    kvCache,
    inventorySyncService,
    logger,
    userId,
    eventSlug,
  } = params;
  const res = await executeCancelRegistration(
    eventModel,
    eventRegistrationModel,
    notificationsService,
    userId,
    eventSlug,
    logger,
  );
  await invalidateAllEventCaches(kvCache, eventSlug);
  await restockCancelledEventRegistrationInAlegra({
    eventModel,
    inventorySyncService,
    eventSlug,
    userId,
    seatCount: res.seatCount,
    hadAlegraStockSynced: res.hadAlegraStockSynced,
  });
  return { message: res.message };
}
