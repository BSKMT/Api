import { Logger } from "@nestjs/common";
import { maskEmail } from "../common/utils/log-redact.util";
import type {
  SyncBatchResult,
  BirdContactCustomData,
} from "./bird-contact.interfaces";
import type { BirdAudienceConfig } from "./bird-contact-classification.helpers";
import { classifyUserAudiencesHelper } from "./bird-contact-classification.helpers";
import {
  normalizePhoneNumberHelper,
  extractNamesHelper,
  extractPhoneHelper,
  extractExternalIdHelper,
  extractDocumentNumberHelper,
} from "./bird-contact-extraction.helpers";
import { isSyntheticInboundEmail, formatBirdError } from "./bird-email.helpers";
import type { BirdClientInstance } from "./bird-realtime.interfaces";
import {
  type BirdBatchEntryOutcome,
  isIdentifierConflictError,
  upsertSingleContactWithRecovery,
  removeContactsFromStaleAudiences,
} from "./bird-contact-recovery.helpers";

const CONTACTS_BATCH_CHUNK_SIZE = 100;

interface BatchContactCandidate {
  email: string;
  externalId: string | null;
  targetAudienceId: string;
  removeAudienceIds: string[];
  entry: {
    email: string;
    phone_number?: string;
    first_name?: string;
    last_name?: string;
    external_id?: string;
    data: BirdContactCustomData;
  };
}

function buildBatchCandidate(
  audiences: BirdAudienceConfig,
  userDoc: Record<string, unknown>,
): BatchContactCandidate | null {
  const rawEmail = userDoc["email"];
  if (typeof rawEmail !== "string") return null;
  const email = rawEmail.trim().toLowerCase();
  if (!email || isSyntheticInboundEmail(email)) return null;

  const profile =
    (userDoc["profile"] as Record<string, Record<string, unknown>>) || {};
  const datosPersonales = profile["datos-personales"] || {};
  const contacto = profile["contacto"] || {};
  const identityVerification =
    (userDoc["identityVerification"] as Record<string, unknown>) || {};

  const { primerNombre, primerApellido } = extractNamesHelper(
    datosPersonales,
    userDoc,
    identityVerification,
  );
  const phone = normalizePhoneNumberHelper(
    extractPhoneHelper(userDoc, contacto),
  );
  const externalId = extractExternalIdHelper(userDoc);
  const documentNumber = extractDocumentNumberHelper(
    datosPersonales,
    identityVerification,
  );
  const rawCity =
    contacto["ciudad"] ?? contacto["city"] ?? contacto["municipio"];
  const city = typeof rawCity === "string" ? rawCity.trim() : "";

  const classification = classifyUserAudiencesHelper(audiences, userDoc);

  return {
    email,
    externalId,
    targetAudienceId: classification.targetAudienceId,
    removeAudienceIds: classification.removeAudienceIds,
    entry: {
      email,
      phone_number: phone || undefined,
      first_name: primerNombre?.trim() || undefined,
      last_name: primerApellido?.trim() || undefined,
      external_id: externalId || undefined,
      data: {
        ...classification.customData,
        city,
        document_number: documentNumber || "",
      },
    },
  };
}

async function processAudienceBatchChunk(
  client: BirdClientInstance,
  audienceId: string,
  removeAudienceIds: string[],
  chunk: BatchContactCandidate[],
  persistBirdContactId: (
    externalId: string,
    contactId: string,
  ) => Promise<void>,
  logger: Logger,
): Promise<{
  synced: number;
  failed: number;
  errors: Array<{ email: string; error: string }>;
}> {
  let synced = 0;
  let failed = 0;
  const errors: Array<{ email: string; error: string }> = [];

  try {
    // Omit `match_on` so Bird resolves each contact across all supplied identifiers
    // (`external_id`, `email`, `phone_number`) instead of failing when email changed.
    const response = await client.contacts.batch({
      data_mode: "merge",
      audience_ids: [audienceId],
      contacts: chunk.map((c) => c.entry),
    });

    const results = response?.data ?? [];
    const resolvedOutcomes = await Promise.all(
      chunk.map(
        (candidate, idx): Promise<BirdBatchEntryOutcome | undefined> => {
          const initial: BirdBatchEntryOutcome | undefined = results[idx];
          if (
            initial?.status === "failed" &&
            candidate.externalId &&
            isIdentifierConflictError(initial.error)
          ) {
            return upsertSingleContactWithRecovery(
              client,
              audienceId,
              candidate.entry,
              logger,
            ).catch(() => initial);
          }
          return Promise.resolve(initial);
        },
      ),
    );

    const syncedContactIds: string[] = [];
    const persistPromises: Promise<void>[] = [];

    for (let i = 0; i < chunk.length; i++) {
      const candidate = chunk[i];
      const entryRes = resolvedOutcomes[i];

      if (!entryRes || entryRes.status === "failed" || !entryRes.contact_id) {
        failed++;
        errors.push({
          email: maskEmail(candidate.email),
          error:
            entryRes?.error?.message || "Fallo al sincronizar contacto en lote",
        });
        continue;
      }
      synced++;
      syncedContactIds.push(entryRes.contact_id);
      if (candidate.externalId) {
        persistPromises.push(
          persistBirdContactId(candidate.externalId, entryRes.contact_id),
        );
      }
    }

    await Promise.allSettled(persistPromises);
    await removeContactsFromStaleAudiences(
      client,
      removeAudienceIds,
      syncedContactIds,
    );
  } catch (err: unknown) {
    const errMsg = formatBirdError(err);
    failed += chunk.length;
    for (const candidate of chunk) {
      errors.push({ email: maskEmail(candidate.email), error: errMsg });
    }
  }

  return { synced, failed, errors };
}

export async function executeSyncAllUsersBatchHelper(
  client: BirdClientInstance,
  audiences: BirdAudienceConfig,
  users: Record<string, unknown>[],
  persistBirdContactId: (
    externalId: string,
    contactId: string,
  ) => Promise<void>,
  logger: Logger,
): Promise<SyncBatchResult> {
  logger.log(
    `[BirdContactService] Iniciando sincronización masiva por lotes de ${users.length} usuarios a Bird CRM...`,
  );

  const grouped = new Map<string, BatchContactCandidate[]>();
  let synced = 0;
  let failed = 0;
  const errors: Array<{ email: string; error: string }> = [];

  for (const userDoc of users) {
    const candidate = buildBatchCandidate(audiences, userDoc);
    if (!candidate) {
      failed++;
      errors.push({
        email: "[invalid]",
        error: "Datos de usuario inválidos o correo sintético",
      });
      continue;
    }
    const list = grouped.get(candidate.targetAudienceId) ?? [];
    list.push(candidate);
    grouped.set(candidate.targetAudienceId, list);
  }

  const chunkJobs: Array<{
    audienceId: string;
    removeAudienceIds: string[];
    chunk: BatchContactCandidate[];
  }> = [];

  for (const [audienceId, candidates] of grouped.entries()) {
    const removeAudienceIds = candidates[0]?.removeAudienceIds ?? [];
    for (let i = 0; i < candidates.length; i += CONTACTS_BATCH_CHUNK_SIZE) {
      chunkJobs.push({
        audienceId,
        removeAudienceIds,
        chunk: candidates.slice(i, i + CONTACTS_BATCH_CHUNK_SIZE),
      });
    }
  }

  const chunkResults = await chunkJobs.reduce<
    Promise<
      Array<{
        synced: number;
        failed: number;
        errors: Array<{ email: string; error: string }>;
      }>
    >
  >(async (accPromise, job) => {
    const acc = await accPromise;
    const chunkRes = await processAudienceBatchChunk(
      client,
      job.audienceId,
      job.removeAudienceIds,
      job.chunk,
      persistBirdContactId,
      logger,
    );
    acc.push(chunkRes);
    return acc;
  }, Promise.resolve([]));

  for (const chunkRes of chunkResults) {
    synced += chunkRes.synced;
    failed += chunkRes.failed;
    errors.push(...chunkRes.errors);
  }

  logger.log(
    `[BirdContactService] Sincronización masiva completada: ${synced} exitosos, ${failed} fallidos de un total de ${users.length}.`,
  );

  return { total: users.length, synced, failed, errors };
}
