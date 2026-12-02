import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const CHECKIN_CODE_REGEX = /^(EVT|CRS)-[A-F0-9]{4,8}-[A-F0-9]{4,8}$/;
const OBJECT_ID_REGEX = /^[0-9a-fA-F]{24}$/;
const HEX_SIGNATURE_REGEX = /^[0-9a-f]{64}$/i;

export interface ParsedCheckInInput {
  source: "qr" | "manual";
  checkInCode: string;
  registrationId?: string;
  slug?: string;
  userId?: string;
  ticketType?: "EVENT" | "COURSE";
  signatureValid: boolean;
}

const DEV_FALLBACK_CHECKIN_KEY = randomBytes(32);

function getCheckInHmacKey(): Buffer {
  const secret =
    process.env.PROFILE_TOKEN_SECRET || process.env.BETTER_AUTH_SECRET;
  const isProdOrVercel =
    process.env.NODE_ENV === "production" || process.env.VERCEL === "1";
  if ((!secret || secret.length < 32) && isProdOrVercel) {
    throw new Error(
      "BETTER_AUTH_SECRET o PROFILE_TOKEN_SECRET (>=32 chars) es requerido en producción",
    );
  }
  const keyMaterial =
    secret && secret.length >= 32 ? secret : DEV_FALLBACK_CHECKIN_KEY;
  return createHmac("sha256", keyMaterial)
    .update("bskmt:checkin-qr:hmac-key:v1")
    .digest();
}

export function signQrTicketFields(fields: {
  type: string;
  regId: string;
  code: string;
  slug: string;
  uid: string;
}): string {
  const key = getCheckInHmacKey();
  const canonical = `${fields.type}|${fields.regId}|${fields.code}|${fields.slug}|${fields.uid}`;
  return createHmac("sha256", key).update(canonical).digest("hex");
}

export function verifyQrTicketSignature(fields: {
  type: string;
  regId: string;
  code: string;
  slug: string;
  uid: string;
  sig: string;
}): boolean {
  if (typeof fields.sig !== "string" || !HEX_SIGNATURE_REGEX.test(fields.sig)) {
    return false;
  }
  const expected = signQrTicketFields(fields);
  const actualBuf = Buffer.from(fields.sig.toLowerCase(), "hex");
  const expectedBuf = Buffer.from(expected, "hex");
  if (actualBuf.length !== expectedBuf.length) {
    return false;
  }
  return timingSafeEqual(actualBuf, expectedBuf);
}

export function generateCheckInCode(prefix: "EVT" | "CRS"): string {
  // AUD-H04: 64 bits of CSPRNG entropy (8 bytes -> 16 uppercase hex chars).
  const part1 = randomBytes(4).toString("hex").toUpperCase();
  const part2 = randomBytes(4).toString("hex").toUpperCase();
  return `${prefix}-${part1}-${part2}`;
}

export function buildQrTicketPayload(
  type: "EVENT" | "COURSE",
  data: {
    registrationId: string;
    slug: string;
    checkInCode: string;
    userId: string;
  },
): string {
  const ticketType = `BSK_${type}_TICKET`;
  const normalizedCode = data.checkInCode.trim().toUpperCase();
  const sig = signQrTicketFields({
    type: ticketType,
    regId: data.registrationId,
    code: normalizedCode,
    slug: data.slug,
    uid: data.userId,
  });

  return JSON.stringify({
    schema: "BSK_CHECKIN_V1",
    type: ticketType,
    regId: data.registrationId,
    code: normalizedCode,
    slug: data.slug,
    uid: data.userId,
    ts: Date.now(),
    sig,
  });
}

export function isSignedQrPayload(
  qrCodeData: string | null | undefined,
): boolean {
  if (!qrCodeData || typeof qrCodeData !== "string") {
    return false;
  }
  const parsed = parseCheckInInput(qrCodeData);
  return parsed.source === "qr" && parsed.signatureValid;
}

function parseJsonQrPayload(trimmed: string): ParsedCheckInInput {
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    const type = typeof parsed.type === "string" ? parsed.type.trim() : "";
    const code =
      typeof parsed.code === "string" ? parsed.code.trim().toUpperCase() : "";
    const regId = typeof parsed.regId === "string" ? parsed.regId.trim() : "";
    const slug = typeof parsed.slug === "string" ? parsed.slug.trim() : "";
    const uid = typeof parsed.uid === "string" ? parsed.uid.trim() : "";
    const sig = typeof parsed.sig === "string" ? parsed.sig.trim() : "";

    let ticketType: "EVENT" | "COURSE" | undefined;
    if (type === "BSK_EVENT_TICKET") {
      ticketType = "EVENT";
    } else if (type === "BSK_COURSE_TICKET") {
      ticketType = "COURSE";
    }

    const validFields =
      Boolean(ticketType) &&
      CHECKIN_CODE_REGEX.test(code) &&
      OBJECT_ID_REGEX.test(regId) &&
      slug.length > 0 &&
      uid.length > 0;

    if (!validFields) {
      return { source: "qr", checkInCode: "", signatureValid: false };
    }

    const signatureValid = verifyQrTicketSignature({
      type,
      regId,
      code,
      slug,
      uid,
      sig,
    });

    return {
      source: "qr",
      checkInCode: code,
      registrationId: regId,
      slug,
      userId: uid,
      ticketType,
      signatureValid,
    };
  } catch {
    return { source: "qr", checkInCode: "", signatureValid: false };
  }
}

export function parseCheckInInput(input: string): ParsedCheckInInput {
  const trimmed = input.trim();
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    return parseJsonQrPayload(trimmed);
  }

  const upper = trimmed.toUpperCase();
  if (CHECKIN_CODE_REGEX.test(upper)) {
    return {
      source: "manual",
      checkInCode: upper,
      ticketType: upper.startsWith("EVT-") ? "EVENT" : "COURSE",
      signatureValid: true,
    };
  }

  // AUD-H04: Reject raw MongoDB ObjectIds or arbitrary strings.
  return { source: "manual", checkInCode: "", signatureValid: false };
}
