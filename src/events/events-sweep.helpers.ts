import { BadRequestException, Logger, NotFoundException } from "@nestjs/common";
import { Model } from "mongoose";
import { type EventDocument, EventStatus } from "./schemas/event.schema";
import type { EventRegistrationDocument } from "./schemas/event-registration.schema";
import type { CourseDocument } from "./schemas/course.schema";
import type { CourseEnrollmentDocument } from "./schemas/course-enrollment.schema";
import type { NotificationsService } from "../notifications/notifications.service";
import {
  NotificationType,
  NotificationPriority,
} from "../notifications/schemas/notification.schema";

export async function executeCancelRegistration(
  eventModel: Model<EventDocument>,
  eventRegistrationModel: Model<EventRegistrationDocument>,
  notificationsService: NotificationsService,
  userId: string,
  eventSlug: string,
  logger: Logger,
): Promise<{
  message: string;
  hadAlegraStockSynced: boolean;
  seatCount: number;
}> {
  // AUD-H03: Block cancellation once the event has started or completed.
  const event = await eventModel
    .findOne({ slug: eventSlug })
    .select("status date")
    .lean();
  if (event) {
    const eventStartedOrEnded =
      event.status === EventStatus.COMPLETED ||
      (event.date != null && new Date(event.date).getTime() <= Date.now());
    if (eventStartedOrEnded) {
      throw new BadRequestException(
        "No puedes cancelar la inscripción porque el evento ya inició o finalizó.",
      );
    }
  }

  // AUD-H03 / B-05: Atomically cancel and clear alegraStockSynced returning the pre-update
  // snapshot so Alegra "in" adjustment runs at most once, strictly if stock was deducted.
  const prior = await eventRegistrationModel.findOneAndUpdate(
    {
      userId,
      eventSlug,
      status: { $ne: "CANCELLED" },
      attendanceConfirmed: { $ne: true },
    },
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
    const exists = await eventRegistrationModel
      .findOne({ userId, eventSlug })
      .select("status attendanceConfirmed")
      .lean();
    if (!exists) {
      throw new NotFoundException("Registro no encontrado");
    }
    if (exists.attendanceConfirmed) {
      throw new BadRequestException(
        "No puedes cancelar una inscripción cuya asistencia ya fue confirmada.",
      );
    }
    throw new BadRequestException("El registro ya está cancelado");
  }

  const seatsToRelease = Math.max(1, prior.seatCount ?? 1);
  await eventModel.findOneAndUpdate(
    { slug: eventSlug, registeredCount: { $gte: seatsToRelease } },
    { $inc: { registeredCount: -seatsToRelease } },
  );

  logger.log(`Registration cancelled: user=${userId} event=${eventSlug}`);

  if (prior.paymentConfirmed && prior.transactionReference) {
    logger.warn(
      `REFUND DUE — paid event registration cancelled: user=${userId} event=${eventSlug} ref=${prior.transactionReference}`,
    );
    try {
      await notificationsService.create({
        userId,
        type: NotificationType.CANCELLATION_REFUND_REQUESTED,
        title: "Cancelación de registro — reembolso en revisión",
        message:
          "Recibimos tu cancelación de un registro pago. Un administrador revisará el reembolso en los próximos días hábiles.",
        priority: NotificationPriority.HIGH,
        metadata: {
          event: eventSlug,
          transactionReference: prior.transactionReference,
          refundPending: true,
        },
      });
    } catch {
      // best-effort
    }
  }

  return {
    message: "Registro cancelado exitosamente",
    hadAlegraStockSynced: Boolean(prior.alegraStockSynced),
    seatCount: seatsToRelease,
  };
}

export async function executeSweepStaleRegistrations(
  eventModel: Model<EventDocument>,
  eventRegistrationModel: Model<EventRegistrationDocument>,
  courseModel: Model<CourseDocument>,
  courseEnrollmentModel: Model<CourseEnrollmentDocument>,
  now: Date,
  logger: Logger,
): Promise<{ eventsCancelled: number; coursesCancelled: number }> {
  const STALE_TTL_MS = 48 * 60 * 60 * 1000;
  const cutoff = new Date(now.getTime() - STALE_TTL_MS);

  // AUD-M04: Use updatedAt so freshly re-registered docs aren't immediately swept,
  // and repeat paymentConfirmed/transactionReference guards inside the atomic updates.
  const staleRegs = await eventRegistrationModel
    .find({
      status: "PENDING",
      updatedAt: { $lt: cutoff },
      paymentConfirmed: { $ne: true },
      transactionReference: null,
    })
    .limit(500);

  const eventResults = await Promise.all(
    staleRegs.map(async (reg) => {
      const cancelled = await eventRegistrationModel.findOneAndUpdate(
        {
          _id: reg._id,
          status: "PENDING",
          paymentConfirmed: { $ne: true },
          transactionReference: null,
        },
        { $set: { status: "CANCELLED", confirmedAt: null } },
        { returnDocument: "after" },
      );
      if (!cancelled) return false;
      const seatsToRelease = Math.max(1, cancelled.seatCount ?? 1);
      await eventModel.findOneAndUpdate(
        { slug: reg.eventSlug, registeredCount: { $gte: seatsToRelease } },
        { $inc: { registeredCount: -seatsToRelease } },
      );
      return true;
    }),
  );
  const eventsCancelled = eventResults.filter(Boolean).length;

  const staleEnrollments = await courseEnrollmentModel
    .find({
      status: "PENDING",
      updatedAt: { $lt: cutoff },
      paymentConfirmed: { $ne: true },
      transactionReference: null,
    })
    .limit(500);

  const courseResults = await Promise.all(
    staleEnrollments.map(async (enr) => {
      const cancelled = await courseEnrollmentModel.findOneAndUpdate(
        {
          _id: enr._id,
          status: "PENDING",
          paymentConfirmed: { $ne: true },
          transactionReference: null,
        },
        { $set: { status: "CANCELLED" } },
        { returnDocument: "after" },
      );
      if (!cancelled) return false;
      await courseModel.findOneAndUpdate(
        { slug: enr.courseSlug, enrolledCount: { $gt: 0 } },
        { $inc: { enrolledCount: -1 } },
      );
      return true;
    }),
  );
  const coursesCancelled = courseResults.filter(Boolean).length;

  logger.log(
    `sweepStaleRegistrations: ${eventsCancelled} events, ${coursesCancelled} courses released`,
  );
  return { eventsCancelled, coursesCancelled };
}
