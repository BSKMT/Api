import { Logger } from "@nestjs/common";
import { Model } from "mongoose";
import QRCode from "qrcode";
import type { EventRegistrationDocument } from "./schemas/event-registration.schema";
import type { EventDocument } from "./schemas/event.schema";
import type { UserDocument } from "../users/schemas/user.schema";
import type { BirdEmailService } from "../bird/bird-email.service";
import { generateTicketPdf } from "./tickets/ticket-pdf.generator";
import {
  buildQrTicketPayload,
  isSignedQrPayload,
} from "./events-checkin.helpers";
import { deriveRecipientName } from "./events-ticket-common.helper";

export { dispatchConfirmedCourseTicketNotification } from "./courses-ticket-notification.helper";

function formatMeetingTime(
  meetingTime?: string | null,
  departureTime?: string | null,
): string | undefined {
  if (!meetingTime) {
    return undefined;
  }
  const departureSuffix = departureTime ? ` · Salida: ${departureTime}` : "";
  return `Encuentro: ${meetingTime}${departureSuffix}`;
}

async function releaseEventEmailClaim(
  eventRegistrationModel: Model<EventRegistrationDocument>,
  registrationId: EventRegistrationDocument["_id"],
): Promise<void> {
  await eventRegistrationModel
    .updateOne(
      { _id: registrationId },
      { $set: { confirmationEmailSent: false, confirmationEmailSentAt: null } },
    )
    .exec();
}

export async function dispatchConfirmedEventTicketNotification(
  registration: EventRegistrationDocument,
  event: EventDocument,
  eventRegistrationModel: Model<EventRegistrationDocument>,
  userModel: Model<UserDocument>,
  birdEmailService: BirdEmailService,
  panelBaseUrl: string,
  logger: Logger,
): Promise<void> {
  // AUD-L03: Atomically claim email dispatch so concurrent calls never double-send or overwrite via stale .save().
  const claimed = await eventRegistrationModel.findOneAndUpdate(
    {
      _id: registration._id,
      status: "CONFIRMED",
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
      await releaseEventEmailClaim(eventRegistrationModel, claimed._id);
      logger.warn(
        `No se pudo enviar notificación de ticket de evento: usuario ${claimed.userId} sin correo registrado.`,
      );
      return;
    }

    const {
      name: recipientName,
      phone,
      plate,
    } = deriveRecipientName(user, "Piloto BSK");

    const checkInCode =
      claimed.checkInCode ||
      `EVT-${String(claimed._id).slice(-8).toUpperCase()}`;

    const qrPayload =
      claimed.qrCodeData && isSignedQrPayload(claimed.qrCodeData)
        ? claimed.qrCodeData
        : buildQrTicketPayload("EVENT", {
            registrationId: String(claimed._id),
            slug: event.slug,
            checkInCode,
            userId: claimed.userId,
          });

    // 1. Generar DataURL de QR para el cuerpo HTML del correo
    const qrDataUrl = await QRCode.toDataURL(qrPayload, {
      width: 240,
      margin: 1,
      color: {
        dark: "#090d16",
        light: "#ffffff",
      },
    });

    const dateFormatted = new Date(event.date).toLocaleDateString("es-CO", {
      weekday: "long",
      year: "numeric",
      month: "long",
      day: "numeric",
    });

    const timeText = formatMeetingTime(event.meetingTime, event.departureTime);

    // 2. Generar el PDF oficial de alta resolución adjunto
    let pdfBuffer: Buffer | undefined;
    try {
      pdfBuffer = await generateTicketPdf({
        type: "EVENT",
        title: event.title,
        recipientName,
        recipientEmail: user.email,
        recipientPhone: phone,
        vehiclePlate: plate,
        checkInCode,
        qrPayload,
        dateText: dateFormatted,
        timeText,
        locationText: event.location,
        meetingPointText: event.meetingPoint ?? undefined,
        coordinatorName: event.coordinatorName ?? undefined,
      });
    } catch (pdfErr) {
      logger.error(
        `Error generando PDF adjunto para ticket ${checkInCode}: ${
          pdfErr instanceof Error ? pdfErr.message : String(pdfErr)
        }`,
      );
    }

    const panelUrl = `${panelBaseUrl.replace(/\/$/, "")}/eventos/${event.slug}`;

    // 3. Enviar correo vía Bird Email
    const sent = await birdEmailService.sendTicketNotificationEmail({
      to: user.email,
      recipientName,
      type: "EVENT",
      title: event.title,
      slug: event.slug,
      checkInCode,
      qrDataUrl,
      dateText: dateFormatted,
      timeText,
      locationText: event.location,
      meetingPointText: event.meetingPoint ?? undefined,
      coordinatorName: event.coordinatorName ?? undefined,
      panelUrl,
      pdfBuffer,
    });

    if (sent) {
      logger.log(
        `Notificación y ticket de evento ${event.slug} enviados exitosamente a ${user.email} (código ${checkInCode})`,
      );
    } else {
      await releaseEventEmailClaim(eventRegistrationModel, claimed._id);
    }
  } catch (err) {
    await releaseEventEmailClaim(eventRegistrationModel, claimed._id).catch(
      () => {},
    );
    logger.error(
      `Fallo inesperado despachando notificación de ticket de evento ${event.slug}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
}
