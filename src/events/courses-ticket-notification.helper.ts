import { Logger } from "@nestjs/common";
import { Model } from "mongoose";
import QRCode from "qrcode";
import type { CourseEnrollmentDocument } from "./schemas/course-enrollment.schema";
import type { CourseDocument } from "./schemas/course.schema";
import type { UserDocument } from "../users/schemas/user.schema";
import type { BirdEmailService } from "../bird/bird-email.service";
import { generateTicketPdf } from "./tickets/ticket-pdf.generator";
import {
  buildQrTicketPayload,
  isSignedQrPayload,
} from "./events-checkin.helpers";
import { deriveRecipientName } from "./events-ticket-common.helper";

async function releaseCourseEmailClaim(
  courseEnrollmentModel: Model<CourseEnrollmentDocument>,
  enrollmentId: CourseEnrollmentDocument["_id"],
): Promise<void> {
  await courseEnrollmentModel
    .updateOne(
      { _id: enrollmentId },
      { $set: { confirmationEmailSent: false, confirmationEmailSentAt: null } },
    )
    .exec();
}

function resolveCourseDisplayFields(course: CourseDocument): {
  locationText: string;
  dateFormatted: string;
  timeText?: string;
} {
  const meta = course.metadata || {};
  const locationText =
    (meta.locationOrLink as string) ||
    (course.format === "virtual"
      ? "Aula Virtual BSK Academy"
      : "Autódromo de Tocancipá / Pista BSK");

  const dateFormatted = course.date
    ? new Date(course.date).toLocaleDateString("es-CO", {
        weekday: "long",
        year: "numeric",
        month: "long",
        day: "numeric",
      })
    : "Fecha programada en aula/pista";

  const timeText = course.durationHours
    ? `Duración: ${course.durationHours} horas`
    : undefined;

  return { locationText, dateFormatted, timeText };
}

function resolveCourseQrPayload(
  claimed: CourseEnrollmentDocument,
  courseSlug: string,
  checkInCode: string,
): string {
  if (claimed.qrCodeData && isSignedQrPayload(claimed.qrCodeData)) {
    return claimed.qrCodeData;
  }
  return buildQrTicketPayload("COURSE", {
    registrationId: String(claimed._id),
    slug: courseSlug,
    checkInCode,
    userId: claimed.userId,
  });
}

async function tryGenerateCourseTicketPdf(
  params: Parameters<typeof generateTicketPdf>[0],
  checkInCode: string,
  logger: Logger,
): Promise<Buffer | undefined> {
  try {
    return await generateTicketPdf(params);
  } catch (pdfErr) {
    logger.error(
      `Error generando PDF adjunto para ticket de curso ${checkInCode}: ${
        pdfErr instanceof Error ? pdfErr.message : String(pdfErr)
      }`,
    );
    return undefined;
  }
}

export async function dispatchConfirmedCourseTicketNotification(
  enrollment: CourseEnrollmentDocument,
  course: CourseDocument,
  courseEnrollmentModel: Model<CourseEnrollmentDocument>,
  userModel: Model<UserDocument>,
  birdEmailService: BirdEmailService,
  panelBaseUrl: string,
  logger: Logger,
): Promise<void> {
  // AUD-L03: Atomically claim email dispatch so concurrent calls never double-send or overwrite via stale .save().
  const claimed = await courseEnrollmentModel.findOneAndUpdate(
    {
      _id: enrollment._id,
      status: { $in: ["ACTIVE", "COMPLETED"] },
      confirmationEmailSent: { $ne: true },
    },
    {
      $set: {
        confirmationEmailSent: true,
        confirmationEmailSentAt: new Date(),
      },
    },
    { returnDocument: "after" },
  );
  if (!claimed) {
    return;
  }

  try {
    const user = await userModel.findById(claimed.userId).lean();
    if (!user?.email) {
      await releaseCourseEmailClaim(courseEnrollmentModel, claimed._id);
      logger.warn(
        `No se pudo enviar notificación de ticket de curso: usuario ${claimed.userId} sin correo registrado.`,
      );
      return;
    }

    const { name: recipientName, phone } = deriveRecipientName(
      user,
      "Estudiante BSK",
    );
    const checkInCode =
      claimed.checkInCode ||
      `CRS-${String(claimed._id).slice(-8).toUpperCase()}`;
    const qrPayload = resolveCourseQrPayload(claimed, course.slug, checkInCode);

    // 1. Generar DataURL de QR
    const qrDataUrl = await QRCode.toDataURL(qrPayload, {
      width: 240,
      margin: 1,
      color: {
        dark: "#090d16",
        light: "#ffffff",
      },
    });

    const { locationText, dateFormatted, timeText } =
      resolveCourseDisplayFields(course);

    // 2. Generar el PDF oficial
    const pdfBuffer = await tryGenerateCourseTicketPdf(
      {
        type: "COURSE",
        title: course.title,
        categoryOrLevel: course.level,
        format: course.format,
        recipientName,
        recipientEmail: user.email,
        recipientPhone: phone,
        checkInCode,
        qrPayload,
        dateText: dateFormatted,
        timeText,
        locationText,
        coordinatorName: course.coordinatorName ?? undefined,
      },
      checkInCode,
      logger,
    );

    const panelUrl = `${panelBaseUrl.replace(/\/$/, "")}/cursos/${course.slug}`;

    // 3. Enviar correo vía Bird Email
    const sent = await birdEmailService.sendTicketNotificationEmail({
      to: user.email,
      recipientName,
      type: "COURSE",
      title: course.title,
      slug: course.slug,
      checkInCode,
      qrDataUrl,
      dateText: dateFormatted,
      timeText,
      locationText,
      coordinatorName: course.coordinatorName ?? undefined,
      panelUrl,
      pdfBuffer,
    });

    if (sent) {
      logger.log(
        `Notificación y ticket de curso ${course.slug} enviados exitosamente a ${user.email} (código ${checkInCode})`,
      );
    } else {
      await releaseCourseEmailClaim(courseEnrollmentModel, claimed._id);
    }
  } catch (err) {
    await releaseCourseEmailClaim(courseEnrollmentModel, claimed._id).catch(
      () => {},
    );
    logger.error(
      `Fallo inesperado despachando notificación de ticket de curso ${course.slug}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
}
