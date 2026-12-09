import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
  Logger,
} from "@nestjs/common";
import { Model } from "mongoose";
import { EventDocument } from "../../events/schemas/event.schema";
import { EventRegistrationDocument } from "../../events/schemas/event-registration.schema";
import { UserRole } from "../../users/schemas/user.schema";
import type { KvCacheService } from "../../kv/kv-cache.service";
import { parsePositiveInt } from "../../common/utils/pagination.util";
import { sanitizeForLog } from "../../common/utils/log-redact.util";

export function clampEventsPagination(rawLimit?: number, rawPage?: number) {
  const limit = parsePositiveInt(rawLimit, 50, 100);
  const page = parsePositiveInt(rawPage, 1, 10000);
  const skip = (page - 1) * limit;
  return { limit, page, skip };
}

export function sanitizeRegistrationsForActor<T>(
  items: T[],
  actorRole?: string,
): T[] {
  const normalizedRole = (actorRole || "").toLowerCase();
  const isAdmin = normalizedRole === "admin" || normalizedRole === "superadmin";
  if (isAdmin) return items;

  return items.map((r) => {
    if (
      r &&
      typeof r === "object" &&
      "companionData" in r &&
      (r as { companionData?: Record<string, unknown> }).companionData
    ) {
      const copy: Record<string, unknown> = {
        ...(r as Record<string, unknown>),
      };
      const redacted: Record<string, unknown> = {
        ...(copy["companionData"] as Record<string, unknown>),
      };
      delete redacted["documentId"];
      delete redacted["phone"];
      delete redacted["email"];
      copy["companionData"] =
        Object.keys(redacted).length > 0 ? redacted : null;
      return copy as unknown as T;
    }
    return r;
  });
}

export async function incrementSeatOnReconfirm(
  eventModel: Model<EventDocument>,
  eventSlug: string,
  seatCount = 1,
): Promise<void> {
  const event = await eventModel.findOne({ slug: eventSlug });
  if (!event) return;

  const safeSeats = Math.max(1, Math.floor(seatCount));
  const maxCap = event.maxCapacity;
  if (maxCap != null && maxCap > 0) {
    const updateResult = await eventModel.findOneAndUpdate(
      {
        slug: eventSlug,
        $expr: {
          $lte: [
            {
              $add: [
                { $ifNull: ["$registeredCount", 0] },
                { $ifNull: ["$posSoldCount", 0] },
                safeSeats,
              ],
            },
            maxCap,
          ],
        },
      },
      { $inc: { registeredCount: safeSeats } },
      { returnDocument: "after" },
    );
    if (!updateResult) {
      throw new BadRequestException(
        "El evento ha alcanzado su capacidad máxima",
      );
    }
  } else {
    await eventModel.updateOne(
      { slug: eventSlug },
      { $inc: { registeredCount: safeSeats } },
    );
  }
}

export async function invalidateEventCacheHelper(
  kvCache: KvCacheService,
  slug?: string,
): Promise<void> {
  await kvCache.delete("events:stats");
  await kvCache.invalidatePrefix("events:upcoming:");
  await kvCache.invalidatePrefix("events:featured:");
  if (slug) await kvCache.delete(`event:slug:${slug}`);
}

export async function executeAdminConfirmRegistration(
  registrationModel: Model<EventRegistrationDocument>,
  eventModel: Model<EventDocument>,
  registrationId: string,
  logger: Logger,
  actorId = "",
  actorRole = "",
): Promise<EventRegistrationDocument> {
  const registration = await registrationModel.findById(registrationId);
  if (!registration) {
    throw new NotFoundException("Registro no encontrado");
  }
  if (registration.status === "CONFIRMED") {
    throw new BadRequestException("El registro ya está confirmado");
  }

  const normalizedRole = (actorRole || "").toLowerCase();
  const isElevatedAdmin =
    normalizedRole === String(UserRole.ADMIN) ||
    normalizedRole === String(UserRole.SUPERADMIN);
  if (!registration.paymentConfirmed && !isElevatedAdmin) {
    logger.warn(
      `Blocked unpaid event registration confirm: id=${sanitizeForLog(registrationId)} actor=${sanitizeForLog(actorId || "unknown")} role=${sanitizeForLog(actorRole || "unknown")}`,
    );
    throw new ForbiddenException(
      "Solo un Administrador o Superadministrador puede confirmar manualmente un registro sin pago verificado.",
    );
  }

  const prevStatus = registration.status;
  const seatsToClaim = Math.max(1, registration.seatCount ?? 1);
  if (prevStatus === "CANCELLED") {
    await incrementSeatOnReconfirm(
      eventModel,
      registration.eventSlug,
      seatsToClaim,
    );
  }

  const updated = await registrationModel.findOneAndUpdate(
    { _id: registrationId, status: prevStatus },
    { $set: { status: "CONFIRMED", confirmedAt: new Date() } },
    { returnDocument: "after" },
  );
  if (!updated) {
    if (prevStatus === "CANCELLED") {
      await eventModel.updateOne(
        {
          slug: registration.eventSlug,
          registeredCount: { $gte: seatsToClaim },
        },
        { $inc: { registeredCount: -seatsToClaim } },
      );
    }
    throw new BadRequestException(
      "El estado del registro cambió concurrentemente",
    );
  }
  logger.log(
    `Registration admin-confirmed: id=${sanitizeForLog(registrationId)} actor=${sanitizeForLog(actorId || "unknown")}`,
  );
  return updated;
}

export async function executeAdminCancelRegistration(
  registrationModel: Model<EventRegistrationDocument>,
  eventModel: Model<EventDocument>,
  registrationId: string,
  logger: Logger,
  actorId = "",
): Promise<{
  registration: EventRegistrationDocument;
  hadAlegraStockSynced: boolean;
}> {
  // M-05 / B-05: Atomically cancel and clear alegraStockSynced returning pre-update snapshot.
  const prior = await registrationModel.findOneAndUpdate(
    { _id: registrationId, status: { $ne: "CANCELLED" } },
    {
      $set: {
        status: "CANCELLED",
        confirmedAt: null,
        alegraStockSynced: false,
      },
    },
    { returnDocument: "before" },
  );
  if (!prior) {
    const existing = await registrationModel.findById(registrationId).lean();
    if (!existing) {
      throw new NotFoundException("Registro no encontrado");
    }
    throw new BadRequestException("El registro ya está cancelado");
  }

  const seatsToRelease = Math.max(1, prior.seatCount ?? 1);
  await eventModel.findOneAndUpdate(
    { slug: prior.eventSlug, registeredCount: { $gte: seatsToRelease } },
    { $inc: { registeredCount: -seatsToRelease } },
  );

  logger.log(
    `Registration admin-cancelled: id=${sanitizeForLog(registrationId)} actor=${sanitizeForLog(actorId || "unknown")}`,
  );
  const priorPlain = (typeof prior.toObject === "function"
    ? prior.toObject()
    : prior) as unknown as Record<string, unknown>;
  const cancelled = {
    ...priorPlain,
    status: "CANCELLED",
    confirmedAt: null,
    alegraStockSynced: false,
  } as unknown as EventRegistrationDocument;
  return {
    registration: cancelled,
    hadAlegraStockSynced: Boolean(prior.alegraStockSynced),
  };
}
