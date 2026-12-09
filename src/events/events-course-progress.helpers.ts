import { BadRequestException, Logger, NotFoundException } from "@nestjs/common";
import { Model } from "mongoose";
import * as crypto from "node:crypto";
import type { CourseDocument } from "./schemas/course.schema";
import type { CourseEnrollmentDocument } from "./schemas/course-enrollment.schema";
import type { NotificationsService } from "../notifications/notifications.service";
import {
  NotificationType,
  NotificationPriority,
} from "../notifications/schemas/notification.schema";

export async function executeCourseProgress(
  courseModel: Model<CourseDocument>,
  courseEnrollmentModel: Model<CourseEnrollmentDocument>,
  userId: string,
  courseSlug: string,
  progress: number,
): Promise<CourseEnrollmentDocument> {
  const enrollment = await courseEnrollmentModel.findOne({
    userId,
    courseSlug,
  });

  if (!enrollment) {
    throw new NotFoundException("Inscripción no encontrada");
  }

  if (enrollment.status !== "ACTIVE") {
    throw new BadRequestException("La inscripción no está activa");
  }

  const clampedInput = Math.min(100, Math.max(0, progress));
  const currentProgress = enrollment.progress ?? 0;

  const lastUpdated = enrollment.updatedAt
    ? new Date(enrollment.updatedAt).getTime()
    : 0;
  const now = Date.now();
  if (
    clampedInput > currentProgress &&
    lastUpdated > 0 &&
    now - lastUpdated < 5000
  ) {
    throw new BadRequestException(
      "Por favor tómate un momento para asimilar el contenido antes de continuar avanzando.",
    );
  }

  const MAX_PROGRESS_DELTA_PER_REQUEST = 10;
  const nextProgress = Math.min(
    100,
    Math.max(currentProgress, clampedInput),
    currentProgress + MAX_PROGRESS_DELTA_PER_REQUEST,
  );
  enrollment.progress = nextProgress;

  if (enrollment.progress === 100 && !enrollment.completedAt) {
    await assertCourseCompletionEligible(courseModel, enrollment, courseSlug);
    enrollment.status = "COMPLETED";
    enrollment.completedAt = new Date();
    enrollment.certificateId = `BSK-${courseSlug.toUpperCase().slice(0, 3)}-${crypto.randomUUID()}`;
  }

  return enrollment.save();
}

async function assertCourseCompletionEligible(
  courseModel: Model<CourseDocument>,
  enrollment: CourseEnrollmentDocument,
  courseSlug: string,
): Promise<void> {
  if (!enrollment.paymentConfirmed) {
    throw new BadRequestException(
      "No puedes completar el curso sin un pago confirmado",
    );
  }

  // AUD-M05: Non-virtual (presencial/semipresencial) courses require coordinator-confirmed attendance.
  const course = await courseModel
    .findOne({ slug: courseSlug })
    .select("format")
    .lean();
  if (!course) {
    throw new NotFoundException("Curso no encontrado");
  }
  if (course.format !== "virtual" && !enrollment.attendanceConfirmed) {
    throw new BadRequestException(
      "Los cursos presenciales y semipresenciales requieren asistencia confirmada por el coordinador antes de completarse.",
    );
  }

  const MIN_LEARNING_TIME_MS = 15 * 60 * 1000;
  const enrolledAt = enrollment.createdAt
    ? new Date(enrollment.createdAt).getTime()
    : 0;
  if (
    Date.now() - enrolledAt > 0 &&
    Date.now() - enrolledAt < MIN_LEARNING_TIME_MS
  ) {
    throw new BadRequestException(
      "Aún no puedes marcar el curso como completado. Avanza por los módulos e inténtalo más tarde.",
    );
  }
}

export async function executeCancelCourseEnrollment(
  courseModel: Model<CourseDocument>,
  courseEnrollmentModel: Model<CourseEnrollmentDocument>,
  notificationsService: NotificationsService,
  userId: string,
  courseSlug: string,
  logger: Logger,
): Promise<{ message: string; hadAlegraStockSynced: boolean }> {
  // AUD-H03 / B-05: Atomically cancel and clear alegraStockSynced returning the pre-update
  // snapshot so Alegra "in" adjustment runs at most once, strictly if stock was deducted.
  const prior = await courseEnrollmentModel.findOneAndUpdate(
    {
      userId,
      courseSlug,
      status: { $nin: ["CANCELLED", "COMPLETED"] },
      attendanceConfirmed: { $ne: true },
    },
    { $set: { status: "CANCELLED", alegraStockSynced: false } },
    { returnDocument: "before" },
  );

  if (!prior) {
    const exists = await courseEnrollmentModel
      .findOne({ userId, courseSlug })
      .select("status attendanceConfirmed")
      .lean();
    if (!exists) {
      throw new NotFoundException("Inscripción no encontrada");
    }
    if (exists.status === "COMPLETED") {
      throw new BadRequestException(
        "No puedes cancelar un curso que ya fue completado.",
      );
    }
    if (exists.attendanceConfirmed) {
      throw new BadRequestException(
        "No puedes cancelar una inscripción cuya asistencia ya fue confirmada.",
      );
    }
    throw new BadRequestException("La inscripción ya está cancelada");
  }

  await courseModel.findOneAndUpdate(
    { slug: courseSlug, enrolledCount: { $gt: 0 } },
    { $inc: { enrolledCount: -1 } },
  );

  logger.log(
    `Course enrollment cancelled: user=${userId} course=${courseSlug}`,
  );

  if (prior.paymentConfirmed && prior.transactionReference) {
    logger.warn(
      `REFUND DUE — paid course enrollment cancelled: user=${userId} course=${courseSlug} ref=${prior.transactionReference}`,
    );
    try {
      await notificationsService.create({
        userId,
        type: NotificationType.CANCELLATION_REFUND_REQUESTED,
        title: "Cancelación de curso — reembolso en revisión",
        message:
          "Recibimos tu cancelación de un curso pago. Un administrador revisará el reembolso en los próximos días hábiles.",
        priority: NotificationPriority.HIGH,
        metadata: {
          course: courseSlug,
          transactionReference: prior.transactionReference,
          refundPending: true,
        },
      });
    } catch {
      // best-effort
    }
  }

  return {
    message: "Inscripción cancelada exitosamente",
    hadAlegraStockSynced: Boolean(prior.alegraStockSynced),
  };
}
