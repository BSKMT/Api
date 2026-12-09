import {
  BadRequestException,
  ConflictException,
  Logger,
  NotFoundException,
} from "@nestjs/common";
import { Model } from "mongoose";
import { type EventDocument, EventStatus } from "./schemas/event.schema";
import type { EventRegistrationDocument } from "./schemas/event-registration.schema";
import type { RegisterEventDto } from "./dto/register-event.dto";
import { maskUserId } from "../common/utils/log-redact.util";

export async function validateEventForRegistration(
  eventModel: Model<EventDocument>,
  eventSlug: string,
): Promise<EventDocument> {
  const event = await eventModel.findOne({ slug: eventSlug });
  if (!event) {
    throw new NotFoundException("Evento no encontrado");
  }
  if (event.status !== EventStatus.PUBLISHED) {
    throw new BadRequestException("El evento no está disponible para registro");
  }
  if (new Date(event.date) < new Date()) {
    throw new BadRequestException(
      "No puedes registrarte en un evento que ya ocurrió",
    );
  }
  return event;
}

export function determineMembershipStatus(
  isMember: boolean,
  dto: RegisterEventDto,
  event: EventDocument,
): string {
  if (isMember) {
    return event.membersFree ? "active-member" : "member-paid";
  }
  const hasNonMemberPrice = (event.nonMemberPrice ?? 0) > 0;
  // AUD-L04: Non-members registering with a companion on an event that charges companionPrice must pay.
  const hasCompanionPrice =
    dto.attendanceMode === "with-companion" && (event.companionPrice ?? 0) > 0;
  if (
    hasNonMemberPrice ||
    hasCompanionPrice ||
    dto.registrationType === "managed"
  ) {
    return "non-member-paid";
  }
  return "non-member-free";
}

export function determineInitialStatus(
  membershipStatus: string,
  dto: RegisterEventDto,
): string {
  if (membershipStatus === "active-member" && dto.attendanceMode === "solo") {
    return "CONFIRMED";
  }
  return "PENDING";
}

export async function incrementEventRegisteredCount(
  eventModel: Model<EventDocument>,
  eventSlug: string,
  event: { maxCapacity?: number | null },
  seatCount = 1,
): Promise<void> {
  const maxCap = event.maxCapacity;
  const safeSeats = Math.max(1, Math.floor(seatCount));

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
        safeSeats > 1
          ? "No hay suficientes cupos disponibles para ti y tu acompañante."
          : "El evento ha alcanzado su capacidad máxima",
      );
    }
  } else {
    await eventModel.updateOne(
      { slug: eventSlug },
      { $inc: { registeredCount: safeSeats } },
    );
  }
}

import {
  generateCheckInCode,
  buildQrTicketPayload,
} from "./events-checkin.helpers";

export interface EventRegistrationState {
  dto: RegisterEventDto;
  status: string;
  membershipStatus: string;
  userId: string;
  event: EventDocument;
}

export async function updateCancelledRegistration(
  eventModel: Model<EventDocument>,
  eventRegistrationModel: Model<EventRegistrationDocument>,
  existing: EventRegistrationDocument,
  state: EventRegistrationState,
  logger: Logger,
): Promise<EventRegistrationDocument> {
  const { dto, status, membershipStatus, userId, event } = state;
  // AUD-L03/H04: Issue a fresh CSPRNG checkInCode & signed QR so any cancelled ticket is invalidated.
  const checkInCode = generateCheckInCode("EVT");
  const qrCodeData = buildQrTicketPayload("EVENT", {
    registrationId: String(existing._id),
    slug: dto.eventSlug,
    checkInCode,
    userId,
  });

  const seatCount = dto.attendanceMode === "with-companion" ? 2 : 1;

  // M-05: Atomically claim CANCELLED -> new status before incrementing capacity.
  const saved = await eventRegistrationModel.findOneAndUpdate(
    { _id: existing._id, status: "CANCELLED" },
    {
      $set: {
        registrationType: dto.registrationType,
        attendanceMode: dto.attendanceMode,
        seatCount,
        alegraStockSynced: false,
        alegraAdjustmentId: null,
        status,
        membershipStatus,
        confirmedAt: status === "CONFIRMED" ? new Date() : null,
        paymentConfirmed: false,
        waiverAccepted: false,
        waiverAcceptedAt: null,
        waiverAcceptedIp: null,
        transactionReference: null,
        companionData: null,
        attendanceConfirmed: false,
        attendedAt: null,
        checkedInBy: null,
        checkedInByName: null,
        confirmationEmailSent: false,
        confirmationEmailSentAt: null,
        checkInCode,
        qrCodeData,
      },
    },
    { returnDocument: "after" },
  );
  if (!saved) {
    throw new ConflictException("Ya estás registrado para este evento");
  }

  try {
    await incrementEventRegisteredCount(
      eventModel,
      dto.eventSlug,
      event,
      seatCount,
    );
  } catch (err) {
    await eventRegistrationModel.updateOne(
      { _id: saved._id },
      { $set: { status: "CANCELLED", confirmedAt: null } },
    );
    throw err;
  }

  logger.log(
    `Event re-registration after cancellation: user=${userId} event=${dto.eventSlug} status=${status}`,
  );
  return saved;
}

export async function createNewRegistration(
  eventModel: Model<EventDocument>,
  eventRegistrationModel: Model<EventRegistrationDocument>,
  state: EventRegistrationState,
  logger: Logger,
): Promise<EventRegistrationDocument> {
  const { dto, status, membershipStatus, userId, event } = state;
  const seatCount = dto.attendanceMode === "with-companion" ? 2 : 1;
  const checkInCode = generateCheckInCode("EVT");
  const registration = new eventRegistrationModel({
    userId,
    eventSlug: dto.eventSlug,
    registrationType: dto.registrationType,
    attendanceMode: dto.attendanceMode,
    seatCount,
    alegraStockSynced: false,
    status,
    membershipStatus,
    confirmedAt: status === "CONFIRMED" ? new Date() : null,
    checkInCode,
    attendanceConfirmed: false,
  });

  registration.qrCodeData = buildQrTicketPayload("EVENT", {
    registrationId: String(registration._id),
    slug: dto.eventSlug,
    checkInCode,
    userId,
  });

  let saved: EventRegistrationDocument;
  try {
    saved = await registration.save();
  } catch (err: unknown) {
    // AUD-L03: Convert concurrent duplicate-key E11000 into HTTP 409 Conflict.
    if (err && typeof err === "object" && "code" in err && err.code === 11000) {
      throw new ConflictException("Ya estás registrado para este evento");
    }
    throw err;
  }

  try {
    await incrementEventRegisteredCount(
      eventModel,
      dto.eventSlug,
      event,
      seatCount,
    );
  } catch (err) {
    await eventRegistrationModel.deleteOne({ _id: saved._id }).exec();
    throw err;
  }
  logger.log(
    `Event registration: user=${maskUserId(userId)} event=${dto.eventSlug} status=${status}`,
  );
  return saved;
}

export function validateConfirmationPrerequisites(
  registration: EventRegistrationDocument,
): void {
  const { membershipStatus, attendanceMode } = registration;

  const isMemberPaidSolo =
    membershipStatus === "member-paid" && attendanceMode === "solo";
  const isMemberPaidWithCompanion =
    membershipStatus === "member-paid" && attendanceMode === "with-companion";
  const isMemberFreeSolo =
    membershipStatus === "active-member" && attendanceMode === "solo";
  const isMemberFreeWithCompanion =
    membershipStatus === "active-member" && attendanceMode === "with-companion";
  const isNonMemberPaid = membershipStatus === "non-member-paid";
  const isNonMemberFreeSolo =
    membershipStatus === "non-member-free" && attendanceMode === "solo";
  const isNonMemberFreeWithCompanion =
    membershipStatus === "non-member-free" &&
    attendanceMode === "with-companion";

  if (isMemberPaidSolo) {
    requirePayment(registration);
    requireWaiver(registration);
    return;
  }
  if (isMemberPaidWithCompanion) {
    requirePayment(registration);
    requireCompanionData(registration);
    requireWaiver(registration);
    return;
  }
  if (isMemberFreeSolo) {
    return;
  }
  if (isMemberFreeWithCompanion) {
    requirePayment(registration);
    requireCompanionData(registration);
    return;
  }
  if (isNonMemberPaid) {
    requirePayment(registration);
    if (attendanceMode === "with-companion") {
      requireCompanionData(registration);
    }
    return;
  }
  if (isNonMemberFreeSolo) {
    requireWaiver(registration);
    return;
  }
  if (isNonMemberFreeWithCompanion) {
    requireWaiver(registration);
    requireCompanionData(registration);
  }
}

function requirePayment(registration: EventRegistrationDocument): void {
  if (!registration.paymentConfirmed) {
    throw new BadRequestException(
      registration.membershipStatus === "active-member"
        ? "Pago del acompañante pendiente"
        : "Pago pendiente",
    );
  }
}

function requireCompanionData(registration: EventRegistrationDocument): void {
  if (!registration.companionData) {
    throw new BadRequestException("Datos del acompañante requeridos");
  }
}

function requireWaiver(registration: EventRegistrationDocument): void {
  if (!registration.waiverAccepted) {
    throw new BadRequestException(
      "Debes aceptar la exoneración de responsabilidad",
    );
  }
}
