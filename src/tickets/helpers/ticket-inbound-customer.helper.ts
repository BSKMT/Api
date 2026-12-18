import { TicketChannel } from "../schemas/ticket.schema";
import { extractUserName } from "./ticket-actions.helper";
import { normalizePhoneNumberHelper } from "../../bird/bird-contact-extraction.helpers";
import { UsersService } from "../../users/users.service";
import { BirdWhatsappService } from "../../bird/bird-whatsapp.service";
import { BirdSmsService } from "../../bird/bird-sms.service";

export async function resolveInboundCustomer(
  params: {
    channel: TicketChannel;
    from: string;
    senderName?: string;
    emailAuthenticated?: boolean;
  },
  usersService: UsersService,
): Promise<{
  customerName: string;
  customerEmail: string;
  customerPhone: string | null;
  userId: string | null;
}> {
  const { channel, from, senderName, emailAuthenticated } = params;
  let customerName = senderName || "Cliente";
  let customerEmail: string;
  let customerPhone: string | null = null;
  let userId: string | null = null;

  if (channel === TicketChannel.EMAIL) {
    customerEmail = from.toLowerCase().trim();
    if (emailAuthenticated === true) {
      const user = await usersService
        .findByEmail(customerEmail)
        .catch(() => null);
      if (user) {
        userId = String(user._id);
        customerName = extractUserName(user) || customerName;
        customerPhone = user.phoneVerified ? user.phone || null : null;
      }
    }
  } else {
    customerPhone = normalizePhoneNumberHelper(from) || from;
    const user = await usersService
      .findByVerifiedPhone(customerPhone)
      .catch(() => null);
    if (user) {
      userId = String(user._id);
      customerName = extractUserName(user) || customerName;
      customerEmail = user.email || "";
    } else {
      const cleanDigits = customerPhone.replace(/\D/g, "");
      const safeId =
        cleanDigits || customerPhone.toLowerCase().replace(/[^a-z0-9]/g, "_");
      customerEmail = `${safeId}@inbound.bskmt.com`;
    }
  }

  return { customerName, customerEmail, customerPhone, userId };
}

export function dispatchInboundAutoResponse(
  channel: TicketChannel,
  ticketNumber: string,
  customerName: string,
  customerPhone: string | null,
  birdWhatsappService: BirdWhatsappService,
  birdSmsService: BirdSmsService,
): void {
  if (!customerPhone) return;

  if (channel === TicketChannel.WHATSAPP) {
    void birdWhatsappService.sendNotificationWhatsapp({
      to: customerPhone,
      title: `Servicio al Cliente BSKMT #${ticketNumber}`,
      message: `¡Hola ${customerName}! 👋 Gracias por comunicarte con el Servicio al Cliente de BSK Motorcycle Team. Hemos recibido tu mensaje y asignado el Ticket #[${ticketNumber}]. Un asesor te atenderá por este mismo canal en el menor tiempo posible.`,
    });
  } else if (channel === TicketChannel.SMS) {
    void birdSmsService.sendNotificationSms({
      to: customerPhone,
      title: `BSKMT #${ticketNumber}`,
      message: `BSKMT: Recibimos tu mensaje [Ticket #${ticketNumber}]. Un asesor te atenderá a la brevedad.`,
    });
  }
}
