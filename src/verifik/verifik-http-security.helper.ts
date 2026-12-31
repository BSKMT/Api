import { Logger } from "@nestjs/common";
import type {
  VerifikFailureReason,
  VerifikRawResponse,
} from "./verifik.interfaces";

export type { VerifikFailureReason } from "./verifik.interfaces";

export const MAX_VERIFIK_RESPONSE_BYTES = 1_048_576; // 1 MiB cap against memory DoS

export function isVerifikAuthFailure(reason: VerifikFailureReason): boolean {
  return reason === "unauthorized" || reason === "forbidden";
}

export function normalizeVerifikBearerToken(
  rawToken: string | undefined,
): string | null {
  if (!rawToken) return null;
  let token = rawToken.trim();
  if (/^bearer\s+/i.test(token)) {
    token = token.replace(/^bearer\s+/i, "").trim();
  } else if (/^jwt\s+/i.test(token)) {
    token = token.replace(/^jwt\s+/i, "").trim();
  }
  if (!token || /\s/.test(token)) {
    return null;
  }
  return token;
}

export function validateVerifikBaseUrl(rawUrl: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }

  const host = parsed.hostname.toLowerCase();
  const isOfficialVerifikHost =
    host === "api.verifik.co" ||
    host === "verifik.app" ||
    host.endsWith(".verifik.co");
  const isTestLoopback =
    process.env.NODE_ENV === "test" &&
    (host === "localhost" || host === "127.0.0.1");

  if (
    parsed.username ||
    parsed.password ||
    (!isTestLoopback && parsed.port !== "")
  ) {
    return null;
  }
  if (!isOfficialVerifikHost && !isTestLoopback) {
    return null;
  }
  if (!isTestLoopback && parsed.protocol !== "https:") {
    return null;
  }

  let normalized = parsed.origin + parsed.pathname;
  while (normalized.endsWith("/")) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

export function isVerifikOutOfService409(body: VerifikRawResponse): boolean {
  const code = typeof body.code === "string" ? body.code.toLowerCase() : "";
  const msg =
    typeof body.message === "string" ? body.message.toLowerCase() : "";
  return (
    code === "conflict" ||
    code === "endpoint_out_of_service" ||
    msg.includes("endpoint_out_of_service") ||
    msg.includes("out_of_service") ||
    msg.includes("unable to resolve") ||
    msg.includes("temporarily unavailable")
  );
}

export function extractVerifikRawError(body: VerifikRawResponse): string {
  if (typeof body.message === "string" && body.message.trim()) {
    return body.message.trim();
  }
  if (typeof body.error === "string" && body.error.trim()) {
    return body.error.trim();
  }
  if (typeof body.code === "string" && body.code.trim()) {
    return body.code.trim();
  }
  return "unknown";
}

async function readBoundedTextStream(
  response: Response,
  logger: Logger,
  path: string,
): Promise<string | null> {
  if (!response.body || typeof response.body.getReader !== "function") {
    const fallbackText = await response.text();
    if (Buffer.byteLength(fallbackText, "utf8") > MAX_VERIFIK_RESPONSE_BYTES) {
      logger.error(
        `Verifik response body for ${path} exceeded ${MAX_VERIFIK_RESPONSE_BYTES} bytes`,
      );
      return null;
    }
    return fallbackText;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      totalBytes += value.byteLength;
      if (totalBytes > MAX_VERIFIK_RESPONSE_BYTES) {
        await reader.cancel().catch(() => {});
        logger.error(
          `Verifik response stream for ${path} exceeded ${MAX_VERIFIK_RESPONSE_BYTES} bytes`,
        );
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function readBoundedJsonBody(
  response: Response,
  logger: Logger,
  path: string,
): Promise<VerifikRawResponse | null> {
  const contentLengthHeader = response.headers.get("content-length");
  if (contentLengthHeader) {
    const declaredBytes = Number(contentLengthHeader);
    if (
      Number.isFinite(declaredBytes) &&
      declaredBytes > MAX_VERIFIK_RESPONSE_BYTES
    ) {
      logger.error(
        `Verifik response for ${path} exceeded size cap (${declaredBytes} bytes)`,
      );
      return null;
    }
  }

  // LOW-01: Stream-bound body reads to prevent chunked responses without Content-Length from exhausting memory.
  const rawText = await readBoundedTextStream(response, logger, path);
  if (rawText === null) {
    return null;
  }

  try {
    const parsed: unknown = JSON.parse(rawText);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    return parsed;
  } catch {
    logger.error(
      `Verifik returned a non-JSON body (${response.status}) for ${path}`,
    );
    return null;
  }
}
