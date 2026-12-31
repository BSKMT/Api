import { Logger } from "@nestjs/common";
import type { BirdWebhookEvent } from "./bird-realtime.interfaces";
import type { TicketsService } from "../tickets/tickets.service";
import { TicketChannel } from "../tickets/schemas/ticket.schema";
import { maskEmail, maskPhone } from "../common/utils/log-redact.util";
import { extractInboundMessageFromWebhook } from "./bird-webhook-extract.helpers";

export type { ExtractedInboundWebhookMessage } from "./bird-webhook-extract.helpers";
export { extractInboundMessageFromWebhook };

export type InboundEmailBodyFetcher = (
  inboundMessageId: string,
) => Promise<string | null>;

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
