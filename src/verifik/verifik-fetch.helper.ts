import { Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import type { EnvironmentConfig } from "../config/config.interface";
import { sanitizeForLog } from "../common/utils/log-redact.util";
import type {
  VerifikFailureDetails,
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

async function readBoundedJsonBody(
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

type VerifikFetchFailure = VerifikFailureDetails;

type VerifikFetchResult =
  | { ok: true; response: Response; body: VerifikRawResponse }
  | VerifikFetchFailure;

const SERVICE_UNAVAILABLE_FAILURE: VerifikFetchFailure = {
  ok: false,
  reason: "unavailable",
  message: "El servicio de verificación no está disponible.",
};

function isVerifikCreditError(body: VerifikRawResponse | null): boolean {
  if (!body) return false;
  const combined = [body.code, body.message, body.error]
    .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
    .join(" ")
    .toLowerCase();
  return /credit|balance|saldo|wallet|insufficient|quota|billing|payment/i.test(
    combined,
  );
}

function resolveVerifikRequestContext(
  configService: ConfigService<EnvironmentConfig>,
  logger: Logger,
): { ok: true; token: string; baseUrl: string } | VerifikFetchFailure {
  const token = normalizeVerifikBearerToken(
    configService.get<string>("VERIFIK_API_TOKEN"),
  );
  if (!token) {
    return {
      ok: false,
      reason: "unavailable",
      message: "El servicio de verificación de identidad no está configurado.",
      upstreamCode: "not_configured",
    };
  }

  const configuredUrl =
    configService.get<string>("VERIFIK_API_URL") ?? "https://api.verifik.co";
  const baseUrl = validateVerifikBaseUrl(configuredUrl);
  if (!baseUrl) {
    logger.error("Verifik request blocked: VERIFIK_API_URL failed allowlist");
    return {
      ...SERVICE_UNAVAILABLE_FAILURE,
      upstreamCode: "invalid_base_url",
    };
  }

  return { ok: true, token, baseUrl };
}

function resolveVerifikAuthHint(
  isUnauthorized: boolean,
  creditExhausted: boolean,
): string {
  if (isUnauthorized) {
    return "check VERIFIK_API_TOKEN (Verifik JWT expires every 30 days)";
  }
  if (creditExhausted) {
    return "Verifik account credits exhausted";
  }
  return "check Verifik plan permissions or account credits";
}

function resolveVerifikUpstreamCode(
  errorBody: { code?: unknown } | null,
  creditExhausted: boolean,
  rawDetail: string,
): string {
  if (typeof errorBody?.code === "string" && errorBody.code.trim()) {
    return sanitizeForLog(errorBody.code.trim()).slice(0, 80);
  }
  if (creditExhausted) {
    return "insufficient_credits";
  }
  return rawDetail.slice(0, 80);
}

async function classifyVerifikAuthFailure(
  response: Response,
  logger: Logger,
  path: string,
): Promise<VerifikFetchFailure> {
  const isUnauthorized = response.status === 401;
  const isPaymentRequired = response.status === 402;
  const errorBody = await readBoundedJsonBody(response, logger, path).catch(
    () => null,
  );
  const rawDetail = errorBody
    ? sanitizeForLog(extractVerifikRawError(errorBody)).slice(0, 180)
    : "non-json-or-empty";
  const creditExhausted =
    isPaymentRequired || (!isUnauthorized && isVerifikCreditError(errorBody));
  const hint = resolveVerifikAuthHint(isUnauthorized, creditExhausted);
  logger.error(
    `Verifik responded ${response.status} for ${path} (${rawDetail}) — ${hint}`,
  );
  const upstreamCode = isPaymentRequired
    ? "insufficient_credits"
    : resolveVerifikUpstreamCode(errorBody, creditExhausted, rawDetail);
  return {
    ok: false,
    reason: isUnauthorized ? "unauthorized" : "forbidden",
    message: "El servicio de verificación no está disponible.",
    upstreamStatus: response.status,
    upstreamCode,
  };
}

async function classifyVerifikHttpFailure(
  response: Response,
  logger: Logger,
  path: string,
): Promise<VerifikFetchFailure | null> {
  if (response.status >= 300 && response.status < 400) {
    logger.error(
      `Verifik responded with redirect (${response.status}) for ${path} — blocked to protect Bearer token`,
    );
    return {
      ...SERVICE_UNAVAILABLE_FAILURE,
      upstreamStatus: response.status,
      upstreamCode: "redirect",
    };
  }

  if (
    response.status === 401 ||
    response.status === 402 ||
    response.status === 403
  ) {
    return classifyVerifikAuthFailure(response, logger, path);
  }

  return null;
}

function logVerifikFetchError(
  err: unknown,
  logger: Logger,
  path: string,
): void {
  if (err instanceof Error && err.name === "AbortError") {
    logger.warn(`Verifik request to ${path} timed out`);
    return;
  }
  const detail = err instanceof Error ? err.message : String(err);
  logger.error(`Verifik request to ${path} failed: ${sanitizeForLog(detail)}`);
}

export async function executeVerifikFetch(
  configService: ConfigService<EnvironmentConfig>,
  logger: Logger,
  path: string,
  params: Record<string, string>,
): Promise<VerifikFetchResult> {
  const ctx = resolveVerifikRequestContext(configService, logger);
  if (!ctx.ok) {
    return ctx;
  }

  const timeoutMs = configService.get<number>("VERIFIK_TIMEOUT_MS") ?? 15000;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const query = new URLSearchParams(params).toString();
    const targetUrl = query
      ? `${ctx.baseUrl}${path}?${query}`
      : `${ctx.baseUrl}${path}`;
    const response = await fetch(targetUrl, {
      method: "GET",
      redirect: "manual",
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${ctx.token}`,
      },
      signal: controller.signal,
    });

    const httpFailure = await classifyVerifikHttpFailure(
      response,
      logger,
      path,
    );
    if (httpFailure) {
      return httpFailure;
    }

    const body = await readBoundedJsonBody(response, logger, path);
    if (!body) {
      return {
        ...SERVICE_UNAVAILABLE_FAILURE,
        upstreamStatus: response.status,
        upstreamCode: "invalid_json_body",
      };
    }

    return { ok: true, response, body };
  } catch (err: unknown) {
    logVerifikFetchError(err, logger, path);
    return {
      ...SERVICE_UNAVAILABLE_FAILURE,
      upstreamCode:
        err instanceof Error && err.name === "AbortError"
          ? "timeout"
          : "network_error",
    };
  } finally {
    clearTimeout(timeout);
  }
}
