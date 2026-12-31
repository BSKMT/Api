import { Logger } from "@nestjs/common";
import type {
  AlegraContact,
  AlegraContactCreate,
  ResolvedAlegraContact,
} from "./alegra.interfaces";
import { ALEGRA_KV_PREFIX, ALEGRA_CONTACT_CACHE_TTL } from "./alegra.constants";
import type {
  AlegraDetailedRequestFn,
  AlegraHttpMethod,
} from "./alegra-http.client";
import { maskUserId } from "../common/utils/log-redact.util";
import type { UsersService } from "../users/users.service";
import type { KvCacheService } from "../kv/kv-cache.service";
import {
  buildContactData,
  normalizeIdForComparison,
} from "./alegra-contact-builder.helpers";

export type { AlegraHttpMethod };
export type AlegraRequestFn = <T>(
  method: AlegraHttpMethod,
  path: string,
) => Promise<T | null>;

export { mapDocumentTypeToAlegra } from "./alegra-contact-builder.helpers";
export { buildContactData };

function isUsableClientContact(contact: AlegraContact): boolean {
  if (contact.status === "inactive") return false;
  if (Array.isArray(contact.type) && contact.type.length > 0) {
    return contact.type.includes("client");
  }
  return true;
}

export async function findContactByEmail(
  makeRequest: AlegraRequestFn,
  email: string,
): Promise<AlegraContact | null> {
  const contacts = await makeRequest<AlegraContact[]>(
    "GET",
    `/contacts?query=${encodeURIComponent(email.trim())}&limit=10`,
  );
  if (!contacts || !Array.isArray(contacts)) return null;
  const target = email.trim().toLowerCase();
  return (
    contacts.find(
      (c) =>
        isUsableClientContact(c) && c.email?.trim().toLowerCase() === target,
    ) ?? null
  );
}

export async function findContactByIdentification(
  makeRequest: AlegraRequestFn,
  identification: string,
): Promise<AlegraContact | null> {
  const contacts = await makeRequest<AlegraContact[]>(
    "GET",
    `/contacts?query=${encodeURIComponent(identification.trim())}&limit=10`,
  );
  if (!contacts || !Array.isArray(contacts)) return null;
  const target = normalizeIdForComparison(identification);
  return (
    contacts.find(
      (c) =>
        isUsableClientContact(c) &&
        normalizeIdForComparison(c.identification) === target,
    ) ?? null
  );
}

function extractDuplicateContactId(
  status: number,
  errorText: string | null,
): string | null {
  if (status !== 400 || !errorText) return null;
  try {
    const error = JSON.parse(errorText) as {
      code?: number;
      contactId?: string | number;
    };
    if (error.code === 2006 && error.contactId) {
      return String(error.contactId);
    }
  } catch {
    // Non-JSON error response — ignore
  }
  return null;
}

export async function tryCreateContact(
  makeDetailedRequest: AlegraDetailedRequestFn,
  contactData: AlegraContactCreate,
  logger: Logger,
): Promise<string | null> {
  const res = await makeDetailedRequest<AlegraContact>(
    "POST",
    "/contacts",
    contactData,
  );

  if (res.ok && res.data?.id) {
    logger.log(`Alegra contact created: contactId=${res.data.id}`);
    return String(res.data.id);
  }

  const existingId = extractDuplicateContactId(res.status, res.errorText);
  if (existingId) {
    logger.log(
      `Alegra contact already exists — reusing contactId=${existingId}`,
    );
    return existingId;
  }

  // Fallback: if Alegra rejected optional address fields (e.g. non-DIVIPOLA city/department),
  // retry once without `address` so DIAN invoicing is not blocked by profile address typos.
  if (res.status === 400 && contactData.address) {
    logger.warn(
      "Alegra contact creation returned 400 with address — retrying without optional address field",
    );
    const { address: _omittedAddress, ...minimalContact } = contactData;
    const retryRes = await makeDetailedRequest<AlegraContact>(
      "POST",
      "/contacts",
      minimalContact,
    );
    if (retryRes.ok && retryRes.data?.id) {
      logger.log(
        `Alegra contact created (fallback without address): contactId=${retryRes.data.id}`,
      );
      return String(retryRes.data.id);
    }
    const retryExistingId = extractDuplicateContactId(
      retryRes.status,
      retryRes.errorText,
    );
    if (retryExistingId) {
      logger.log(
        `Alegra contact already exists on retry — reusing contactId=${retryExistingId}`,
      );
      return retryExistingId;
    }
  }

  return null;
}

export async function resolveOrEnsureContact(
  userId: string,
  usersService: UsersService,
  kvCache: KvCacheService,
  makeRequest: AlegraRequestFn,
  makeDetailedRequest: AlegraDetailedRequestFn,
  logger: Logger,
): Promise<ResolvedAlegraContact | null> {
  const user = await usersService.findById(userId);
  if (!user) {
    logger.warn(
      `Cannot create Alegra contact — user not found: ${maskUserId(userId)}`,
    );
    return null;
  }

  const userEmail = user.email?.trim() || null;
  const cacheKey = `${ALEGRA_KV_PREFIX}contact:${userId}`;
  const cachedId = await kvCache.get<string>(cacheKey, true);
  if (cachedId) {
    return { contactId: cachedId, email: userEmail };
  }

  const contactData = buildContactData(user);

  const existingByEmail = userEmail
    ? await findContactByEmail(makeRequest, userEmail)
    : null;
  if (existingByEmail?.id) {
    const contactId = String(existingByEmail.id);
    await kvCache.set(cacheKey, contactId, ALEGRA_CONTACT_CACHE_TTL, true);
    logger.log(
      `Alegra contact found by email: user=${maskUserId(userId)} contactId=${contactId}`,
    );
    return { contactId, email: existingByEmail.email?.trim() || userEmail };
  }

  if (contactData.identification) {
    const existingById = await findContactByIdentification(
      makeRequest,
      contactData.identification,
    );
    if (existingById?.id) {
      const contactId = String(existingById.id);
      await kvCache.set(cacheKey, contactId, ALEGRA_CONTACT_CACHE_TTL, true);
      logger.log(
        `Alegra contact found by identification: user=${maskUserId(userId)} contactId=${contactId}`,
      );
      return { contactId, email: existingById.email?.trim() || userEmail };
    }
  }

  const created = await tryCreateContact(
    makeDetailedRequest,
    contactData,
    logger,
  );
  if (created) {
    await kvCache.set(cacheKey, created, ALEGRA_CONTACT_CACHE_TTL, true);
    logger.log(
      `Alegra contact ready: user=${maskUserId(userId)} contactId=${created}`,
    );
    return { contactId: created, email: userEmail };
  }

  logger.warn(
    `Failed to create/find Alegra contact for user=${maskUserId(userId)}`,
  );
  return null;
}
