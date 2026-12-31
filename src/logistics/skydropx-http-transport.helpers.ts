import { sanitizeForLog } from "../common/utils/log-redact.util";
import {
  buildSkydropxRequestHeaders,
  classifySkydropxHttpError,
  isAllowedLabelPdfUrl,
  isRetryableSkydropxGetStatus,
  MAX_PDF_RESPONSE_BYTES,
  readBoundedBuffer,
  readParsedSkydropxJsonResponse,
  waitMs,
  type SkydropxHttpResult,
} from "./skydropx-http.helpers";
import {
  fetchOAuthAccessToken,
  invalidateCachedAccessToken,
  type SkydropxTransportContext,
} from "./skydropx-oauth.helpers";
import type {
  SkydropxRawQuotation,
  SkydropxRawTrackingEvent,
} from "./skydropx.types";

export interface SkydropxTrackResponse {
  data?:
    | SkydropxRawTrackingEvent[]
    | {
        current_status?: string;
        tracking_events?: SkydropxRawTrackingEvent[];
      };
}

export interface SkydropxCreditsResponse {
  data?: { balance?: number; currency?: string };
  meta?: { country_code?: string };
}

export interface SkydropxPostalLookupResponse {
  data?: Array<{
    place?: string;
    area_level1?: string;
    area_level2?: string;
    area_level3?: string;
    postal_code?: string;
    display_name?: string;
  }>;
}

export interface SkydropxPackagingsResponse {
  data?: Array<{ code: string; name: string }>;
}

export interface SkydropxConsignmentNotesResponse {
  data?: Array<{ consignment_note: string; description: string }>;
}

type SkydropxAttemptOutcome<T> =
  | { action: "return"; result: SkydropxHttpResult<T> }
  | { action: "retry"; refreshedToken: boolean; consumeAttempt: boolean };

async function executeSingleJsonAttempt<T>(
  ctx: SkydropxTransportContext,
  fullUrl: string,
  safePath: string,
  params: {
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
    body?: unknown;
    idempotencyKey?: string;
  },
  attempt: number,
  maxAttempts: number,
  refreshedToken: boolean,
): Promise<SkydropxAttemptOutcome<T>> {
  const token = await fetchOAuthAccessToken(ctx, refreshedToken);
  if (!token) {
    return {
      action: "return",
      result: {
        ok: false,
        kind: "unauthorized",
        status: 401,
        message:
          "No se pudo autenticar contra Skydropx Pro API (OAuth client_credentials).",
      },
    };
  }

  const headers = buildSkydropxRequestHeaders(
    token,
    params.body !== undefined,
    params.idempotencyKey,
  );

  try {
    const res = await fetch(fullUrl, {
      method: params.method,
      headers,
      body: params.body !== undefined ? JSON.stringify(params.body) : undefined,
      redirect: "manual",
      signal: AbortSignal.timeout(ctx.getTimeoutMs()),
    });

    if (res.status >= 300 && res.status < 400) {
      ctx.logger.warn(
        `Skydropx API ${params.method} ${safePath} returned redirect (${res.status}) — blocked`,
      );
      return {
        action: "return",
        result: {
          ok: false,
          kind: "upstream_error",
          status: 502,
          message:
            "Redirección inesperada bloqueada por política de seguridad.",
        },
      };
    }

    if (res.status === 401 && !refreshedToken) {
      await invalidateCachedAccessToken(ctx);
      const retryToken = await fetchOAuthAccessToken(ctx, true);
      if (retryToken) {
        return {
          action: "retry",
          refreshedToken: true,
          consumeAttempt: false,
        };
      }
    }

    if (
      isRetryableSkydropxGetStatus(
        params.method,
        attempt,
        maxAttempts,
        res.status,
      )
    ) {
      await waitMs(500);
      return { action: "retry", refreshedToken, consumeAttempt: true };
    }

    const parsed = await readParsedSkydropxJsonResponse(res);
    if (!res.ok) {
      ctx.logger.warn(
        `Skydropx API ${params.method} ${safePath} returned ${res.status}`,
      );
      return {
        action: "return",
        result: classifySkydropxHttpError(res.status, parsed),
      };
    }

    return {
      action: "return",
      result: { ok: true, status: res.status, data: parsed as T },
    };
  } catch (err: unknown) {
    const msg = sanitizeForLog(
      err instanceof Error ? err.message : String(err),
    );
    ctx.logger.warn(`Skydropx API ${params.method} ${safePath} failed: ${msg}`);
    return {
      action: "return",
      result: {
        ok: false,
        kind: "upstream_error",
        status: 504,
        message:
          "Tiempo de espera agotado o fallo de conectividad con Skydropx.",
      },
    };
  }
}

export async function executeSkydropxJsonRequest<T>(
  ctx: SkydropxTransportContext,
  params: {
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
    path: string;
    body?: unknown;
    idempotencyKey?: string;
    allowRetryOnGet?: boolean;
  },
): Promise<SkydropxHttpResult<T>> {
  if (!ctx.isConfigured()) {
    return {
      ok: false,
      kind: "not_configured",
      status: 503,
      message:
        "La integración logística con Skydropx no está habilitada o no cuenta con credenciales API configuradas.",
    };
  }

  const normalizedPath = params.path.startsWith("/")
    ? params.path
    : `/${params.path}`;
  const fullUrl = `${ctx.getBaseUrl()}${normalizedPath}`;
  const safePath = sanitizeForLog(normalizedPath.split("?")[0]);
  const maxAttempts =
    params.method === "GET" && params.allowRetryOnGet !== false ? 2 : 1;

  let refreshedToken = false;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const outcome: SkydropxAttemptOutcome<T> =
      await executeSingleJsonAttempt<T>(
        ctx,
        fullUrl,
        safePath,
        params,
        attempt,
        maxAttempts,
        refreshedToken,
      );
    if (outcome.action === "return") return outcome.result;
    refreshedToken = outcome.refreshedToken;
    if (!outcome.consumeAttempt) attempt -= 1;
  }

  return {
    ok: false,
    kind: "upstream_error",
    status: 504,
    message: "No fue posible completar la consulta con Skydropx.",
  };
}

export async function pollSkydropxQuotation(
  createFn: () => Promise<SkydropxHttpResult<SkydropxRawQuotation>>,
  getFn: (id: string) => Promise<SkydropxHttpResult<SkydropxRawQuotation>>,
  maxWaitMs = 15_000,
): Promise<SkydropxHttpResult<SkydropxRawQuotation>> {
  const initial = await createFn();
  if (!initial.ok) return initial;

  let current = initial.data;
  if (current.is_completed || !current.id) {
    return initial;
  }

  const quotationId = current.id;
  const deadline = Date.now() + Math.min(25_000, Math.max(3_000, maxWaitMs));
  while (!current.is_completed && Date.now() < deadline) {
    await waitMs(1500);
    const polled = await getFn(quotationId);
    if (!polled.ok) {
      return { ok: true, status: initial.status, data: current };
    }
    current = polled.data;
  }
  return { ok: true, status: initial.status, data: current };
}

/**
 * Secure SSRF-hardened label PDF fetcher.
 * Only downloads HTTPS URLs from verified Skydropx/cloud storage hosts,
 * rejects redirects, enforces 10 MiB cap, and checks `%PDF-` magic bytes.
 */
export async function downloadSkydropxLabelPdf(
  ctx: Pick<SkydropxTransportContext, "logger" | "getTimeoutMs">,
  labelUrl: string,
): Promise<{ ok: true; buffer: Buffer } | { ok: false; message: string }> {
  if (!isAllowedLabelPdfUrl(labelUrl)) {
    return {
      ok: false,
      message: "URL de etiqueta no autorizada por política de seguridad.",
    };
  }

  try {
    const res = await fetch(labelUrl, {
      method: "GET",
      headers: { Accept: "application/pdf" },
      redirect: "manual",
      signal: AbortSignal.timeout(ctx.getTimeoutMs()),
    });

    if (res.status >= 300 && res.status < 400) {
      return {
        ok: false,
        message: "Redirección no permitida al descargar la guía PDF.",
      };
    }
    if (!res.ok) {
      return {
        ok: false,
        message: `No se pudo descargar la guía PDF (HTTP ${res.status}).`,
      };
    }
    const buffer = await readBoundedBuffer(res, MAX_PDF_RESPONSE_BYTES);
    const isPdfMagic =
      buffer.byteLength >= 5 &&
      buffer.subarray(0, 5).toString("ascii") === "%PDF-";
    if (!isPdfMagic) {
      return {
        ok: false,
        message: "El archivo recibido desde el proveedor no es un PDF válido.",
      };
    }
    return { ok: true, buffer };
  } catch (err: unknown) {
    ctx.logger.warn(
      `Failed to proxy Skydropx label PDF: ${sanitizeForLog(err instanceof Error ? err.message : String(err))}`,
    );
    return {
      ok: false,
      message: "Error de red descargando la guía PDF desde Skydropx.",
    };
  }
}
