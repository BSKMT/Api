export const ALLOWED_SKYDROPX_HOSTS = new Set([
  "pro.skydropx.com",
  "api-pro.skydropx.com",
  "sb-pro.skydropx.com",
]);

export const ALLOWED_LABEL_PDF_SUFFIXES = [
  ".skydropx.com",
  ".amazonaws.com",
  ".googleapis.com",
  ".cloudfront.net",
];

export const DEFAULT_PROD_API_URL = "https://pro.skydropx.com/api/v1";
export const DEFAULT_SANDBOX_API_URL = "https://sb-pro.skydropx.com/api/v1";
export const MAX_JSON_RESPONSE_BYTES = 2 * 1024 * 1024; // 2 MiB
export const MAX_PDF_RESPONSE_BYTES = 10 * 1024 * 1024; // 10 MiB
export const TOKEN_CACHE_KEY = "skydropx:oauth:access_token";
export const TOKEN_SAFETY_MARGIN_SECONDS = 120;

export type SkydropxHttpFailureKind =
  | "not_configured"
  | "unauthorized"
  | "validation_error"
  | "insufficient_funds"
  | "not_found"
  | "rate_limited"
  | "upstream_error";

export type SkydropxHttpResult<T> =
  | { ok: true; status: number; data: T }
  | {
      ok: false;
      kind: SkydropxHttpFailureKind;
      status: number;
      message: string;
      rawBody?: unknown;
    };

export function isAllowedSkydropxHost(host: string): boolean {
  const lower = host.toLowerCase();
  return ALLOWED_SKYDROPX_HOSTS.has(lower) || lower.endsWith(".skydropx.com");
}

export function validateSafeSkydropxBaseUrl(rawUrl: string): string {
  let trimmed = rawUrl.trim();
  while (trimmed.endsWith("/")) {
    trimmed = trimmed.slice(0, -1);
  }
  const parsed = new URL(trimmed);
  const host = parsed.hostname.toLowerCase();
  const isTestLoopback =
    process.env.NODE_ENV === "test" &&
    (host === "localhost" || host === "127.0.0.1");

  if (parsed.username || parsed.password) {
    throw new Error("SKYDROPX_API_URL no puede incluir credenciales embebidas");
  }
  if (!isTestLoopback && parsed.port && parsed.port !== "443") {
    throw new Error("SKYDROPX_API_URL no permite puertos no estándar");
  }
  if (!isTestLoopback && parsed.protocol !== "https:") {
    throw new Error("SKYDROPX_API_URL requiere HTTPS obligatorio");
  }
  if (!isAllowedSkydropxHost(host) && !isTestLoopback) {
    throw new Error(
      `Dominio Skydropx no autorizado (${host}). Solo se permiten *.skydropx.com`,
    );
  }
  return trimmed;
}

export function isAllowedLabelPdfUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== "https:") return false;
    if (parsed.username || parsed.password) return false;
    if (parsed.port && parsed.port !== "443") return false;
    const host = parsed.hostname.toLowerCase();
    if (
      host === "localhost" ||
      host === "127.0.0.1" ||
      host === "::1" ||
      /^(10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host)
    ) {
      return false;
    }
    return (
      ALLOWED_SKYDROPX_HOSTS.has(host) ||
      ALLOWED_LABEL_PDF_SUFFIXES.some((suffix) => host.endsWith(suffix))
    );
  } catch {
    return false;
  }
}

export async function readBoundedBuffer(
  res: Response,
  maxBytes: number,
): Promise<Buffer> {
  const cl = Number(res.headers?.get?.("content-length") ?? "");
  if (Number.isFinite(cl) && cl > maxBytes) {
    throw new Error(`Response exceeded ${maxBytes} bytes limit`);
  }
  const reader = res.body?.getReader?.();
  if (!reader) {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      throw new Error(`Response exceeded ${maxBytes} bytes limit`);
    }
    return buf;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`Response exceeded ${maxBytes} bytes limit`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks);
}

function extractFirstErrorArrayMessage(errors: unknown[]): string | null {
  if (errors.length === 0) return null;
  const first: unknown = errors[0];
  if (typeof first === "string") return first.slice(0, 300);
  if (first && typeof first === "object") {
    const errObj = first as Record<string, unknown>;
    const detail = errObj.detail ?? errObj.title ?? errObj.message;
    if (typeof detail === "string" && detail.trim()) {
      return detail.trim().slice(0, 300);
    }
  }
  return null;
}

export function extractSkydropxErrorMessage(
  body: unknown,
  fallback: string,
): string {
  if (!body || typeof body !== "object") return fallback;
  const rec = body as Record<string, unknown>;
  for (const key of ["message", "error_description", "error"] as const) {
    const val = rec[key];
    if (typeof val === "string" && val.trim()) {
      return val.trim().slice(0, 300);
    }
  }
  if (Array.isArray(rec.errors)) {
    const fromArr = extractFirstErrorArrayMessage(rec.errors);
    if (fromArr) return fromArr;
  }
  return fallback;
}

export function classifySkydropxHttpError(
  status: number,
  body: unknown,
): SkydropxHttpResult<never> {
  const rawMsg = extractSkydropxErrorMessage(body, "");
  const lower = rawMsg.toLowerCase();
  if (status === 401 || status === 403) {
    return {
      ok: false,
      kind: "unauthorized",
      status,
      message: rawMsg || "Credenciales de Skydropx rechazadas o sin permisos.",
      rawBody: body,
    };
  }
  if (status === 404) {
    return {
      ok: false,
      kind: "not_found",
      status,
      message: rawMsg || "Recurso no encontrado en Skydropx.",
      rawBody: body,
    };
  }
  if (status === 429) {
    return {
      ok: false,
      kind: "rate_limited",
      status,
      message:
        "Skydropx alcanzó temporalmente el límite de solicitudes. Intenta nuevamente en unos segundos.",
    };
  }
  if (
    status === 402 ||
    lower.includes("insufficient") ||
    lower.includes("saldo insuficiente") ||
    lower.includes("balance")
  ) {
    return {
      ok: false,
      kind: "insufficient_funds",
      status,
      message:
        rawMsg ||
        "Saldo insuficiente en la cuenta Skydropx para emitir esta guía.",
      rawBody: body,
    };
  }
  if (status === 400 || status === 422) {
    return {
      ok: false,
      kind: "validation_error",
      status,
      message:
        rawMsg ||
        "Skydropx rechazó la solicitud por datos incompletos o inválidos.",
      rawBody: body,
    };
  }
  return {
    ok: false,
    kind: "upstream_error",
    status,
    message:
      rawMsg ||
      "El servicio de Skydropx no respondió correctamente. Intenta nuevamente.",
    rawBody: body,
  };
}

export function buildSkydropxRequestHeaders(
  token: string,
  hasBody: boolean,
  idempotencyKey?: string,
): Record<string, string> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    Accept: "application/json",
  };
  if (hasBody) headers["Content-Type"] = "application/json";
  if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;
  return headers;
}

export function isRetryableSkydropxGetStatus(
  method: string,
  attempt: number,
  maxAttempts: number,
  status: number,
): boolean {
  if (method !== "GET" || attempt >= maxAttempts) return false;
  return status === 429 || status === 502 || status === 503 || status === 504;
}

export async function readParsedSkydropxJsonResponse(
  res: Response,
): Promise<unknown> {
  const buf = await readBoundedBuffer(
    res,
    res.ok ? MAX_JSON_RESPONSE_BYTES : 64 * 1024,
  );
  const text = buf.toString("utf8");
  if (!text.trim()) return {};
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return { message: text.slice(0, 300) };
  }
}

export function waitMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
