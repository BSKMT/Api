import type { SuraModality } from "./sura.types";

const ALLOWED_SURA_HOSTS = new Set([
  "api.labsura.com",
  "sura.co",
  "segurossura.com.co",
]);

export const MODALITY_QUOTE_PATH: Record<SuraModality, string> = {
  individual: "/cotizacion/individual",
  convenio: "/cotizacion/convenio",
  colectiva: "/cotizacion/colectiva",
};

export type SuraHttpFailureKind =
  | "not_configured"
  | "business_error"
  | "unauthorized"
  | "not_found"
  | "rate_limited"
  | "upstream_error";

export type SuraHttpResult<T> =
  | {
      ok: true;
      status: number;
      requestId: string | null;
      data: T;
    }
  | {
      ok: false;
      kind: SuraHttpFailureKind;
      status: number;
      requestId: string | null;
      message: string;
      rawBody?: unknown;
    };

function isAllowedSuraHostname(host: string): boolean {
  return (
    ALLOWED_SURA_HOSTS.has(host) ||
    host.endsWith(".labsura.com") ||
    host.endsWith(".sura.co") ||
    host.endsWith(".segurossura.com.co")
  );
}

export function validateSafeSuraBaseUrl(rawUrl: string): string {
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
    throw new Error("SURA API URL must not embed credentials");
  }
  if (!isTestLoopback && parsed.port && parsed.port !== "443") {
    throw new Error("SURA API URL must not use non-standard ports");
  }
  if (!isTestLoopback && parsed.protocol !== "https:") {
    throw new Error("SURA API URL must use HTTPS");
  }
  if (!isAllowedSuraHostname(host) && !isTestLoopback) {
    throw new Error(`Disallowed SURA host: ${host}`);
  }
  return trimmed;
}

export function extractSuraErrorMessage(
  body: unknown,
  fallback: string,
): string {
  if (!body) return fallback;
  if (Array.isArray(body)) {
    const msgs = body
      .map((item) =>
        item && typeof item === "object"
          ? ((item as { mensaje?: string; message?: string }).mensaje ??
            (item as { message?: string }).message ??
            "")
          : "",
      )
      .filter(Boolean);
    return msgs.length > 0 ? msgs.join(" | ") : fallback;
  }
  if (typeof body === "object") {
    const rec = body as { mensaje?: string; message?: string; error?: string };
    return rec.mensaje || rec.message || rec.error || fallback;
  }
  return fallback;
}

export function classifySuraHttpError(
  status: number,
  body: unknown,
  requestId: string | null,
): SuraHttpResult<never> {
  if (status === 401 || status === 403) {
    return {
      ok: false,
      kind: "unauthorized",
      status,
      requestId,
      message: "Credenciales de API SURA rechazadas o no autorizadas.",
    };
  }
  if (status === 404) {
    return {
      ok: false,
      kind: "not_found",
      status,
      requestId,
      message: extractSuraErrorMessage(
        body,
        "Cotización o expedición no encontrada en SURA.",
      ),
      rawBody: body,
    };
  }
  if (status === 429) {
    return {
      ok: false,
      kind: "rate_limited",
      status,
      requestId,
      message:
        "SURA alcanzó temporalmente el límite de solicitudes. Intenta nuevamente en unos segundos.",
    };
  }
  if (status === 400 || status === 415) {
    return {
      ok: false,
      kind: "business_error",
      status,
      requestId,
      message: extractSuraErrorMessage(
        body,
        "SURA rechazó la solicitud por validaciones de negocio.",
      ),
      rawBody: body,
    };
  }
  return {
    ok: false,
    kind: "upstream_error",
    status,
    requestId,
    message: extractSuraErrorMessage(
      body,
      "El servicio de SURA no respondió correctamente. Intenta nuevamente más tarde.",
    ),
  };
}
