import { Logger } from "@nestjs/common";
import type { BirdWebhookEvent } from "./bird-realtime.interfaces";
import type { TicketsService } from "../tickets/tickets.service";
import { TicketChannel } from "../tickets/schemas/ticket.schema";
import { maskEmail, maskPhone } from "../common/utils/log-redact.util";

const NON_INBOUND_EVENT_SEGMENTS = [
  "sent",
  "delivered",
  "read",
  "failed",
  "bounced",
  "complained",
  "opened",
  "clicked",
  "rejected",
  "accepted",
  "deferred",
  "unsubscribed",
  "expired",
  "undelivered",
  "canceled",
  "processed",
  "scheduled",
  "suppression",
];

const OUTBOUND_DIRECTIONS = new Set(["outbound", "sent", "outgoing"]);
const INBOUND_DIRECTIONS = new Set(["inbound", "received"]);

export type InboundEmailBodyFetcher = (
  inboundMessageId: string,
) => Promise<string | null>;

function getNestedProperty(obj: unknown, path: string): string | undefined {
  if (!obj || typeof obj !== "object") return undefined;
  const parts = path.split(".");
  let cur: unknown = obj;
  for (const part of parts) {
    if (
      cur &&
      typeof cur === "object" &&
      part in (cur as Record<string, unknown>)
    ) {
      cur = (cur as Record<string, unknown>)[part];
    } else {
      return undefined;
    }
  }
  if (typeof cur === "string") return cur;
  if (typeof cur === "number") return String(cur);
  return undefined;
}

function isOutboundOrStatusEvent(
  eventName: string,
  direction: string,
): boolean {
  if (OUTBOUND_DIRECTIONS.has(direction)) return true;
  return NON_INBOUND_EVENT_SEGMENTS.some((seg) => eventName.includes(seg));
}

function detectInboundChannel(
  eventName: string,
  entity: Record<string, unknown>,
): TicketChannel | null {
  if (
    eventName.includes("whatsapp") ||
    entity["channel"] === "whatsapp" ||
    entity["platform"] === "whatsapp" ||
    Boolean(entity["whatsapp_id"]) ||
    Boolean(entity["bsuid"]) ||
    Boolean(getNestedProperty(entity, "from.bsuid"))
  ) {
    return TicketChannel.WHATSAPP;
  }
  if (
    eventName.includes("sms") ||
    entity["channel"] === "sms" ||
    Boolean(entity["sms_id"])
  ) {
    return TicketChannel.SMS;
  }
  if (
    eventName.includes("email") ||
    entity["channel"] === "email" ||
    Boolean(entity["inbound_message_id"])
  ) {
    return TicketChannel.EMAIL;
  }
  return null;
}

function extractRecipientTo(entity: Record<string, unknown>): string {
  const rawTo = entity["to"];
  if (Array.isArray(rawTo)) {
    const first = rawTo.find(
      (item): item is string => typeof item === "string" && item.trim() !== "",
    );
    if (first) return first.trim();
  }
  return (
    getNestedProperty(entity, "to.phone_number") ||
    getNestedProperty(entity, "to.phoneNumber") ||
    getNestedProperty(entity, "to.email") ||
    (typeof rawTo === "string" ? rawTo : "") ||
    getNestedProperty(entity, "recipient") ||
    ""
  );
}

function extractInboundMessageId(
  entity: Record<string, unknown>,
): string | undefined {
  return (
    getNestedProperty(entity, "whatsapp_id") ||
    getNestedProperty(entity, "sms_id") ||
    getNestedProperty(entity, "inbound_message_id") ||
    getNestedProperty(entity, "id") ||
    getNestedProperty(entity, "messageId") ||
    getNestedProperty(entity, "message_id")
  );
}

function extractInboundEmailAuthenticated(
  entity: Record<string, unknown>,
): boolean {
  const spf = (
    getNestedProperty(entity, "spf") ||
    getNestedProperty(entity, "auth.spf") ||
    getNestedProperty(entity, "authentication.spf") ||
    getNestedProperty(entity, "email_auth.spf") ||
    ""
  )
    .toLowerCase()
    .trim();
  const dkim = (
    getNestedProperty(entity, "dkim") ||
    getNestedProperty(entity, "auth.dkim") ||
    getNestedProperty(entity, "authentication.dkim") ||
    getNestedProperty(entity, "email_auth.dkim") ||
    ""
  )
    .toLowerCase()
    .trim();
  const dmarc = (
    getNestedProperty(entity, "dmarc") ||
    getNestedProperty(entity, "auth.dmarc") ||
    getNestedProperty(entity, "authentication.dmarc") ||
    getNestedProperty(entity, "email_auth.dmarc") ||
    ""
  )
    .toLowerCase()
    .trim();

  if (dmarc === "pass" || (spf === "pass" && dkim === "pass")) {
    return true;
  }

  const authResults = (
    getNestedProperty(entity, "headers.authentication-results") ||
    getNestedProperty(entity, "authentication_results") ||
    ""
  ).toLowerCase();
  if (
    authResults.includes("dmarc=pass") ||
    (authResults.includes("spf=pass") && authResults.includes("dkim=pass"))
  ) {
    return true;
  }

  return false;
}

export function extractInboundMessageFromWebhook(event: BirdWebhookEvent): {
  channel: TicketChannel;
  from: string;
  to: string;
  text: string;
  senderName?: string;
  messageId?: string;
  inboundEmailId?: string;
  emailAuthenticated?: boolean;
} | null {
  const eventName = (event.type || event.event || "").toLowerCase();
  const entity = event.data || event.entity || {};
  const direction = (
    (entity["direction"] as string | undefined) ||
    (entity["status"] as string | undefined) ||
    ""
  ).toLowerCase();

  if (isOutboundOrStatusEvent(eventName, direction)) {
    return null;
  }

  const isInbound =
    INBOUND_DIRECTIONS.has(direction) ||
    eventName.includes("received") ||
    eventName.includes("inbound");

  if (!isInbound) {
    return null;
  }

  const channel = detectInboundChannel(eventName, entity);
  if (!channel) {
    return null;
  }

  const from =
    getNestedProperty(entity, "from.phone_number") ||
    getNestedProperty(entity, "from.phoneNumber") ||
    getNestedProperty(entity, "from.bsuid") ||
    getNestedProperty(entity, "from.id") ||
    getNestedProperty(entity, "from.username") ||
    getNestedProperty(entity, "from.email") ||
    (typeof entity["from"] === "string" ? entity["from"] : "") ||
    getNestedProperty(entity, "originator") ||
    getNestedProperty(entity, "sender") ||
    getNestedProperty(entity, "contact.id") ||
    getNestedProperty(entity, "contact.phone_number") ||
    "";

  const to = extractRecipientTo(entity);
  const inboundEmailId = getNestedProperty(entity, "inbound_message_id");

  const text =
    getNestedProperty(entity, "text.body") ||
    getNestedProperty(entity, "body.text.text") ||
    getNestedProperty(entity, "body") ||
    getNestedProperty(entity, "text") ||
    getNestedProperty(entity, "content.text") ||
    getNestedProperty(entity, "message") ||
    getNestedProperty(entity, "interactive_reply.title") ||
    getNestedProperty(entity, "interactive.body_text") ||
    getNestedProperty(entity, "image.caption") ||
    getNestedProperty(entity, "video.caption") ||
    getNestedProperty(entity, "document.caption") ||
    (channel === TicketChannel.EMAIL
      ? getNestedProperty(entity, "subject") || ""
      : "");

  if (!from || (!text && !inboundEmailId)) {
    return null;
  }

  const senderName =
    getNestedProperty(entity, "from.display_name") ||
    getNestedProperty(entity, "from.displayName") ||
    getNestedProperty(entity, "from.name") ||
    getNestedProperty(entity, "from.username") ||
    getNestedProperty(entity, "senderName") ||
    undefined;

  const messageId = extractInboundMessageId(entity);

  const emailAuthenticated =
    channel === TicketChannel.EMAIL
      ? extractInboundEmailAuthenticated(entity)
      : undefined;

  return {
    channel,
    from: from.trim(),
    to: to.trim(),
    text: text.trim(),
    senderName,
    messageId,
    inboundEmailId,
    ...(emailAuthenticated !== undefined ? { emailAuthenticated } : {}),
  };
}

export async function handleWebhookInboundMessage(
  event: BirdWebhookEvent,
  ticketsService: TicketsService | undefined,
  logger: Logger,
  fetchEmailBody?: InboundEmailBodyFetcher,
): Promise<void> {
  if (!ticketsService) {
    logger.debug(
      "TicketsService no está disponible para procesar mensaje entrante de webhook",
    );
    return;
  }

  try {
    const extracted = extractInboundMessageFromWebhook(event);
    if (!extracted) {
      logger.debug(
        `Webhook Bird (tipo=${event.type || event.event}) omitido: no contiene mensaje entrante`,
      );
      return;
    }

    let resolvedText = extracted.text;
    if (
      extracted.channel === TicketChannel.EMAIL &&
      extracted.inboundEmailId &&
      fetchEmailBody
    ) {
      const fetchedBody = await fetchEmailBody(extracted.inboundEmailId);
      if (fetchedBody) {
        resolvedText = resolvedText
          ? `${resolvedText}\n\n${fetchedBody}`
          : fetchedBody;
      }
    }

    if (!resolvedText) {
      return;
    }

    const maskedSender = extracted.from.includes("@")
      ? maskEmail(extracted.from)
      : maskPhone(extracted.from);
    logger.log(
      `Mensaje entrante detectado vía Webhook Bird (${extracted.channel}) de ${maskedSender} (len=${resolvedText.length})`,
    );

    const payload: Parameters<TicketsService["handleInboundMessage"]>[0] = {
      channel: extracted.channel,
      from: extracted.from,
      to: extracted.to,
      text: resolvedText,
      senderName: extracted.senderName,
      messageId: extracted.messageId,
    };
    if (extracted.emailAuthenticated !== undefined) {
      payload.emailAuthenticated = extracted.emailAuthenticated;
    }

    await ticketsService.handleInboundMessage(payload);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.error(
      `Error al procesar mensaje entrante de webhook en TicketsService: ${msg}`,
    );
    // AUD-09: Propagate error so controller releases dedup lock and returns 5xx for Bird retry.
    throw err;
  }
}

export async function processBirdWebhookEvent(
  logger: Logger,
  event: BirdWebhookEvent,
  ticketsService?: TicketsService,
  fetchEmailBody?: InboundEmailBodyFetcher,
): Promise<void> {
  return handleWebhookInboundMessage(
    event,
    ticketsService,
    logger,
    fetchEmailBody,
  );
}
