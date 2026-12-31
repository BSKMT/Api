import { Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import type { EnvironmentConfig } from "../config/config.interface";
import { sanitizeForLog } from "../common/utils/log-redact.util";
import type {
  VerifikFailureDetails,
  VerifikRawResponse,
} from "./verifik.interfaces";
import {
  extractVerifikRawError,
  normalizeVerifikBearerToken,
  readBoundedJsonBody,
  validateVerifikBaseUrl,
} from "./verifik-http-security.helper";

export type { VerifikFailureReason } from "./verifik.interfaces";
export {
  MAX_VERIFIK_RESPONSE_BYTES,
  isVerifikAuthFailure,
  normalizeVerifikBearerToken,
  validateVerifikBaseUrl,
  isVerifikOutOfService409,
  extractVerifikRawError,
} from "./verifik-http-security.helper";

type VerifikFetchFailure = VerifikFailureDetails;

export type VerifikFetchResult =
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
