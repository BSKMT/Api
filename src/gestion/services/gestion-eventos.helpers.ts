import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from "@nestjs/common";
import { Model } from "mongoose";
import {
  EventStatus,
  type Event,
  type EventDocument,
} from "../../events/schemas/event.schema";
import type { EventRegistrationDocument } from "../../events/schemas/event-registration.schema";
import {
  UserRole,
  UserSubrole,
  type UserDocument,
} from "../../users/schemas/user.schema";
import { getGestionActorName } from "./gestion-checkin.helpers";
import type { GestionActor } from "./gestion-cursos.helpers";

export async function fetchEnrichedEventRegistrations(
  eventId: string,
  search: string | undefined,
  eventModel: Model<EventDocument>,
  registrationModel: Model<EventRegistrationDocument>,
  userModel: Model<UserDocument>,
  actor: GestionActor,
) {
  const event = await eventModel.findById(eventId).lean();
  if (!event) {
    throw new NotFoundException("Evento no encontrado");
  }

  // M-03: Enforce coordinator scope before returning attendee PII/roster.
  authorizeEventCoordinator(event, actor);

  const filter: Record<string, unknown> = {
    $or: [{ eventId }, { eventSlug: event.slug }],
  };

  if (search && typeof search === "string") {
    const cleanSearch = search.trim().slice(0, 100);
    if (cleanSearch) {
      const searchRegex = new RegExp(
        cleanSearch.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`),
        "i",
      );
      filter.$and = [
        {
          $or: [
            { userEmail: searchRegex },
            { userName: searchRegex },
            { checkInCode: searchRegex },
            { "companionData.fullName": searchRegex },
          ],
        },
      ];
    }
  }

  const registrations = await registrationModel
    .find(filter)
    .sort({ createdAt: -1 })
    .limit(500)
    .lean();

  const userIds = Array.from(
    new Set(registrations.map((r) => r.userId).filter(Boolean)),
  );
  const users = await userModel
    .find({ _id: { $in: userIds } })
    .select(
      "email profile contractorInfo membershipLevel membershipExpired membershipExpiryDate",
    )
    .lean();
  const userMap = new Map(users.map((u) => [String(u._id), u]));

  const enrichedRegistrations = registrations.map((r) => {
    const u = userMap.get(String(r.userId));
    const rawProfile = u?.profile as
      Record<string, Record<string, string>> | undefined;
    const personal = rawProfile?.["datos-personales"];
    const contact = rawProfile?.["contacto"];
    const vehicle = rawProfile?.["vehiculo"];
    const emergency = rawProfile?.["emergencia"];

    const primerNombre =
      typeof personal?.primerNombre === "string" ? personal.primerNombre : "";
    const primerApellido =
      typeof personal?.primerApellido === "string"
        ? personal.primerApellido
        : "";
    const fullName = `${primerNombre} ${primerApellido}`.trim();
    const pilotName = fullName || u?.email || "Piloto BSKMT";

    const contactoNombre =
      typeof emergency?.contactoNombre === "string"
        ? emergency.contactoNombre
        : "";
    const contactoTelefono =
      typeof emergency?.contactoTelefono === "string"
        ? emergency.contactoTelefono
        : "";
    const emergencyContact =
      contactoNombre || contactoTelefono
        ? `${contactoNombre} (${contactoTelefono})`.trim()
        : "No registrado";

    const hasActiveLegend =
      typeof u?.membershipLevel === "string" &&
      u.membershipLevel.toLowerCase() === "legend" &&
      !u.membershipExpired;
    const membershipTier =
      hasActiveLegend || r.membershipStatus === "member"
        ? "Legend"
        : "Estándar";

    return {
      ...r,
      userName: pilotName,
      userEmail: u?.email,
      userPhone: typeof contact?.celular === "string" ? contact.celular : "",
      userPlate: typeof vehicle?.placa === "string" ? vehicle.placa : "",
      vehicleBrand: typeof vehicle?.marca === "string" ? vehicle.marca : "",
      vehicleModel: typeof vehicle?.modelo === "string" ? vehicle.modelo : "",
      emergencyContact,
      membershipTier,
      companion: r.companionData ?? null,
    };
  });

  return {
    event: {
      _id: event._id,
      slug: event.slug,
      title: event.title,
      date: event.date,
      endDate: event.endDate,
      location: event.location,
      meetingPoint: event.meetingPoint,
      meetingTime: event.meetingTime,
      departureTime: event.departureTime,
      registeredCount: event.registeredCount,
      maxCapacity: event.maxCapacity,
      coordinatorId: event.coordinatorId,
      coordinatorName: event.coordinatorName,
      coordinatorEmail: event.coordinatorEmail,
      status: event.status,
    },
    registrations: enrichedRegistrations,
  };
}

export function isEventLeaderOrAdmin(user: GestionActor): boolean {
  return (
    user.role === (UserRole.ADMIN as string) ||
    user.role === (UserRole.SUPERADMIN as string) ||
    (user.subrol as string | null) === (UserSubrole.LIDER_EVENTOS as string)
  );
}

export function validateEventCheckInPrerequisites(
  event:
    | EventDocument
    | {
        status?: string;
        membersFree?: boolean;
        nonMemberPrice?: number | null;
        companionPrice?: number | null;
      },
  reg: EventRegistrationDocument,
): void {
  // AUD-H02: Immediately reject CANCELLED registrations and non-PUBLISHED events.
  if (reg.status === "CANCELLED") {
    throw new BadRequestException(
      "No se puede confirmar asistencia de una inscripción cancelada.",
    );
  }
  if (event.status !== EventStatus.PUBLISHED) {
    throw new BadRequestException(
      "No se puede confirmar asistencia: el evento no se encuentra publicado.",
    );
  }

  if (!reg.waiverAccepted) {
    throw new BadRequestException(
      "No se puede confirmar asistencia: el participante no ha aceptado la exoneración de responsabilidad (waiver).",
    );
  }

  // AUD-H02: Accurate payment predicate aligned with actual schema membershipStatus & attendanceMode values.
  // Free check-in applies exclusively to active club members on events with membersFree enabled.
  const companionPrice =
    event.companionPrice ?? Math.round((event.nonMemberPrice ?? 0) * 0.5);
  const isFreeTier =
    reg.membershipStatus === "active-member" ||
    (reg.membershipStatus === "member" && Boolean(event.membersFree));
  const requiresPayment =
    !isFreeTier ||
    (reg.attendanceMode === "with-companion" && companionPrice > 0);

  if (requiresPayment && !reg.paymentConfirmed) {
    throw new BadRequestException(
      "No se puede confirmar asistencia: el pago de la inscripción aún no ha sido confirmado.",
    );
  }
}

export async function applyEventCheckIn(
  registrationModel: Model<EventRegistrationDocument>,
  reg: EventRegistrationDocument,
  user: GestionActor,
): Promise<{
  updated: EventRegistrationDocument | null;
  checkedByName: string;
}> {
  const checkedByName = getGestionActorName(user);
  const attendedAt = new Date();

  // AUD-M06: Atomic check-in guard prevents duplicate check-in TOCTOU races and cancelled ticket entry.
  const updated = await registrationModel.findOneAndUpdate(
    {
      _id: reg._id,
      attendanceConfirmed: { $ne: true },
      status: { $ne: "CANCELLED" },
    },
    {
      $set: {
        attendanceConfirmed: true,
        attendedAt,
        checkedInBy: user.userId,
        checkedInByName: checkedByName,
        status: "CONFIRMED",
      },
    },
    { returnDocument: "after" },
  );

  return { updated, checkedByName };
}

export function authorizeEventCoordinator(
  event: EventDocument | (Event & { _id: unknown }),
  user: GestionActor,
): void {
  if (isEventLeaderOrAdmin(user)) return;

  if (!event.coordinatorId) {
    throw new BadRequestException(
      "Este evento aún no tiene un coordinador asignado por la Dirección de Eventos en Console. Contacte a la Dirección.",
    );
  }

  if (String(event.coordinatorId) !== String(user.userId)) {
    const assignedName =
      event.coordinatorName || "el gestor designado por la Dirección";
    throw new ForbiddenException(
      `Operación no autorizada: La validación de asistencia en campo para este evento está asignada exclusivamente a ${assignedName}.`,
    );
  }
}
