import { Logger } from "@nestjs/common";
import { Model } from "mongoose";
import { randomUUID } from "node:crypto";
import {
  TicketDocument,
  TicketStatus,
  TicketPriority,
  TicketChannel,
  TicketCategory,
} from "../schemas/ticket.schema";
import { computeInitialSLA } from "./ticket-sla.helper";
import {
  generateTicketNumber,
  isDuplicateTicketNumberError,
} from "./ticket-actions.helper";
import { UsersService } from "../../users/users.service";
import { BirdWhatsappService } from "../../bird/bird-whatsapp.service";
import { BirdSmsService } from "../../bird/bird-sms.service";
import { BirdRealtimeService } from "../../bird/bird-realtime.service";
import { maskEmail, maskPhone } from "../../common/utils/log-redact.util";
import {
  resolveInboundCustomer,
  dispatchInboundAutoResponse,
} from "./ticket-inbound-customer.helper";

export { resolveInboundCustomer, dispatchInboundAutoResponse };

export interface InboundContext {
  ticketModel: Model<TicketDocument>;
  usersService: UsersService;
  birdWhatsappService: BirdWhatsappService;
  birdSmsService: BirdSmsService;
  birdRealtimeService: BirdRealtimeService;
  logger: Logger;
}

function buildOpenInboundTicketFilter(params: {
  channel: TicketChannel;
  customerEmail: string;
  customerPhone: string | null;
  from: string;
  userId: string | null;
}): Record<string, unknown> {
  const { channel, customerEmail, customerPhone, from, userId } = params;
  const openStatusFilter = {
    $in: [
      TicketStatus.NUEVO,
      TicketStatus.ABIERTO,
      TicketStatus.PENDIENTE,
      TicketStatus.EN_PROGRESO,
    ],
  };

  if (userId === null) {
    if (channel === TicketChannel.EMAIL) {
      return {
        status: openStatusFilter,
        "customer.userId": null,
        "customer.email": customerEmail,
      };
    }
    return {
      status: openStatusFilter,
      "customer.userId": null,
      $or: [
        { "customer.phone": customerPhone },
        { "customer.email": customerEmail },
        { "metadata.from": from },
      ],
    };
  }

  if (channel === TicketChannel.EMAIL) {
    return {
      status: openStatusFilter,
      "customer.email": customerEmail,
      $or: [{ "customer.userId": userId }, { "customer.userId": null }],
    };
  }

  return {
    status: openStatusFilter,
    $or: [
      { "customer.userId": userId },
      {
        "customer.userId": null,
        $or: [
          { "customer.phone": customerPhone },
          { "customer.email": customerEmail },
          { "metadata.from": from },
        ],
      },
    ],
  };
}

interface InboundMessageParams {
  channel: TicketChannel;
  from: string;
  to: string;
  text: string;
  senderName?: string;
  messageId?: string;
  emailAuthenticated?: boolean;
}

interface InboundCustomer {
  customerName: string;
  customerEmail: string;
  customerPhone: string | null;
  userId: string | null;
}

async function appendMessageToExistingTicket(
  existingTicket: TicketDocument,
  incomingMsg: {
    messageId: string;
    sender: "customer";
    senderName: string;
    senderEmail?: string;
    content: string;
    isInternalNote: boolean;
    createdAt: Date;
  },
  params: InboundMessageParams,
  customerName: string,
  ctx: InboundContext,
): Promise<TicketDocument> {
  existingTicket.messages.push(incomingMsg);
  existingTicket.status = TicketStatus.ABIERTO;
  existingTicket.auditLog.push({
    action: `inbound_${params.channel}_received`,
    performedBy: customerName,
    details: {
      from: params.from,
      to: params.to,
      snippet: params.text.slice(0, 100),
    },
    timestamp: new Date(),
  });
  const saved = await existingTicket.save();

  if (ctx.birdRealtimeService.isRealtimeConfigured()) {
    void ctx.birdRealtimeService.publishToChannel(
      "private-admin",
      "support.ticket_message_received",
      {
        ticketId: String(saved._id),
        ticketNumber: saved.ticketNumber,
        channel: params.channel,
        from: params.from,
        text: params.text.slice(0, 2000),
        customer: saved.customer,
      },
    );
  }

  ctx.logger.log(
    `Mensaje entrante agregado a Ticket existente #${saved.ticketNumber}`,
  );
  return saved;
}

async function saveNewInboundTicketWithRetry(
  params: InboundMessageParams,
  customer: InboundCustomer,
  incomingMsg: {
    messageId: string;
    sender: "customer";
    senderName: string;
    senderEmail?: string;
    content: string;
    isInternalNote: boolean;
    createdAt: Date;
  },
  ctx: InboundContext,
  attempt = 0,
): Promise<TicketDocument> {
  const priority = TicketPriority.MEDIA;
  const sla = computeInitialSLA(priority);
  const ticketNumber = await generateTicketNumber(ctx.ticketModel);
  const ticket = new ctx.ticketModel({
    ticketNumber,
    subject: `Consulta ${params.channel.toUpperCase()}: ${params.text.slice(0, 45)}${params.text.length > 45 ? "..." : ""}`,
    description: params.text,
    category: TicketCategory.GENERAL,
    priority,
    status: TicketStatus.NUEVO,
    channel: params.channel,
    customer: {
      name: customer.customerName,
      email: customer.customerEmail,
      phone: customer.customerPhone,
      userId: customer.userId,
    },
    messages: [incomingMsg],
    auditLog: [
      {
        action: `ticket_created_via_${params.channel}`,
        performedBy: customer.customerName,
        details: { from: params.from, to: params.to },
        timestamp: new Date(),
      },
    ],
    tags: [params.channel, "inbound_auto"],
    sla,
    metadata: {
      from: params.from,
      to: params.to,
      messageId: params.messageId,
      ...(params.channel === TicketChannel.EMAIL
        ? { emailAuthenticated: Boolean(params.emailAuthenticated) }
        : {}),
    },
  });

  try {
    return await ticket.save();
  } catch (err: unknown) {
    if (isDuplicateTicketNumberError(err) && attempt < 4) {
      return saveNewInboundTicketWithRetry(
        params,
        customer,
        incomingMsg,
        ctx,
        attempt + 1,
      );
    }
    throw err;
  }
}

export async function processInboundMessage(
  params: InboundMessageParams,
  ctx: InboundContext,
): Promise<TicketDocument> {
  const { channel, from, text, senderName, messageId, emailAuthenticated } =
    params;
  const maskedFrom = from.includes("@") ? maskEmail(from) : maskPhone(from);
  ctx.logger.log(
    `handleInboundMessage: canal=${channel}, remitente=${maskedFrom}, len=${text.length}`,
  );

  if (messageId) {
    const existingDuplicate = await ctx.ticketModel.findOne({
      "messages.messageId": messageId,
    });
    if (existingDuplicate) {
      ctx.logger.debug(
        `handleInboundMessage: mensaje duplicado omitido (messageId=${messageId})`,
      );
      return existingDuplicate;
    }
  }

  const customer = await resolveInboundCustomer(
    { channel, from, senderName, emailAuthenticated },
    ctx.usersService,
  );
  const { customerName, customerEmail, customerPhone, userId } = customer;

  const queryFilter = buildOpenInboundTicketFilter({
    channel,
    customerEmail,
    customerPhone,
    from,
    userId,
  });

  const existingTicket = await ctx.ticketModel
    .findOne(queryFilter)
    .sort({ updatedAt: -1 });

  const incomingMsg = {
    messageId: messageId || randomUUID(),
    sender: "customer" as const,
    senderName: customerName,
    senderEmail: customerEmail,
    content: text,
    isInternalNote: false,
    createdAt: new Date(),
  };

  if (existingTicket && existingTicket.messages.length < 200) {
    return appendMessageToExistingTicket(
      existingTicket,
      incomingMsg,
      params,
      customerName,
      ctx,
    );
  }

  const saved = await saveNewInboundTicketWithRetry(
    params,
    customer,
    incomingMsg,
    ctx,
  );

  if (ctx.birdRealtimeService.isRealtimeConfigured()) {
    void ctx.birdRealtimeService.publishToChannel(
      "private-admin",
      "support.ticket_created",
      {
        ticketId: String(saved._id),
        ticketNumber: saved.ticketNumber,
        subject: saved.subject,
        category: saved.category,
        priority: saved.priority,
        status: saved.status,
        channel: saved.channel,
        customer: saved.customer,
        createdAt: saved.createdAt,
      },
    );
  }

  dispatchInboundAutoResponse(
    channel,
    saved.ticketNumber,
    customerName,
    customerPhone,
    ctx.birdWhatsappService,
    ctx.birdSmsService,
  );

  ctx.logger.log(
    `Nuevo Ticket #${saved.ticketNumber} creado automáticamente vía ${channel}`,
  );
  return saved;
}
