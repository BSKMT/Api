import { Logger } from "@nestjs/common";
import { maskEmail } from "../common/utils/log-redact.util";
import type { BirdContactCustomData } from "./bird-contact.interfaces";
import type { BirdAudienceConfig } from "./bird-contact-classification.helpers";
import type { BirdClientInstance } from "./bird-realtime.interfaces";

export interface BirdBatchEntryPayload {
  email: string;
  phone_number?: string;
  first_name?: string;
  last_name?: string;
  external_id?: string;
  data: BirdContactCustomData;
}

export interface BirdBatchEntryOutcome {
  contact_id?: string;
  status: "created" | "updated" | "failed";
  error?: {
    code?: string;
    message?: string;
    param?: string;
    type?: string;
  };
}

export function getManagedAudienceIds(audiences: BirdAudienceConfig): string[] {
  return [
    audiences.usersId,
    audiences.membersId,
    audiences.employeesId,
    audiences.adminsId,
  ];
}

export function isIdentifierConflictError(error?: {
  code?: string;
  message?: string;
  param?: string;
}): boolean {
  const code = (error?.code ?? "").toLowerCase();
  const msg = (error?.message ?? "").toLowerCase();
  const param = (error?.param ?? "").toLowerCase();
  return (
    code.includes("conflict") ||
    code.includes("duplicate") ||
    code.includes("already_exists") ||
    msg.includes("already exists") ||
    msg.includes("multiple contacts") ||
    msg.includes("external_id") ||
    param === "external_id" ||
    param === "phone_number" ||
    param === "email"
  );
}

export function isPhoneConflictError(error?: {
  code?: string;
  message?: string;
  param?: string;
}): boolean {
  const msg = (error?.message ?? "").toLowerCase();
  const param = (error?.param ?? "").toLowerCase();
  return param === "phone_number" || msg.includes("phone");
}

export async function upsertSingleContactWithRecovery(
  client: BirdClientInstance,
  targetAudienceId: string,
  entry: BirdBatchEntryPayload,
  logger: Logger,
): Promise<BirdBatchEntryOutcome> {
  // Omit `match_on` per Bird Contacts Batch API spec so Bird matches across ALL
  // supplied identifiers (`external_id`, `email`, `phone_number`). This cleanly
  // updates the existing contact when a user changes email or when a legacy
  // email-only contact receives its MongoDB `external_id`.
  const primaryResponse = await client.contacts.batch({
    data_mode: "merge",
    audience_ids: [targetAudienceId],
    contacts: [entry],
  });
  let outcome: BirdBatchEntryOutcome | undefined = primaryResponse?.data?.[0];
  if (!outcome) {
    throw new Error("Respuesta vacía de Bird Contacts Batch API");
  }

  if (
    outcome.status !== "failed" ||
    !entry.external_id ||
    !isIdentifierConflictError(outcome.error)
  ) {
    return outcome;
  }

  // Fallback 1: authoritative match on immutable BSKMT `external_id`
  const byExternalResponse = await client.contacts.batch({
    match_on: "external_id",
    data_mode: "merge",
    audience_ids: [targetAudienceId],
    contacts: [entry],
  });
  outcome = byExternalResponse?.data?.[0] ?? outcome;

  if (
    outcome.status === "failed" &&
    entry.phone_number &&
    isPhoneConflictError(outcome.error)
  ) {
    // Fallback 2: preserve authoritative email/name/role/audiences when phone collides
    // with another Bird workspace contact
    logger.warn(
      `[BirdContactService] Conflicto de teléfono para ${maskEmail(entry.email)}; reintentando sync por external_id sin phone_number.`,
    );
    const entryWithoutPhone: BirdBatchEntryPayload = {
      email: entry.email,
      first_name: entry.first_name,
      last_name: entry.last_name,
      external_id: entry.external_id,
      data: entry.data,
    };
    const withoutPhoneResponse = await client.contacts.batch({
      match_on: "external_id",
      data_mode: "merge",
      audience_ids: [targetAudienceId],
      contacts: [entryWithoutPhone],
    });
    outcome = withoutPhoneResponse?.data?.[0] ?? outcome;
  }

  return outcome;
}

export async function removeContactsFromStaleAudiences(
  client: BirdClientInstance,
  removeAudienceIds: string[],
  contactIds: string[],
): Promise<void> {
  if (removeAudienceIds.length === 0 || contactIds.length === 0) return;

  await Promise.allSettled(
    removeAudienceIds.map(async (audienceId) => {
      if (typeof client.audiences.removeContacts === "function") {
        await client.audiences.removeContacts(audienceId, {
          contact_ids: contactIds,
        });
        return;
      }
      await Promise.allSettled(
        contactIds.map((cId) =>
          client.audiences.removeContact(audienceId, cId),
        ),
      );
    }),
  );
}
