import { Injectable, Logger, Optional } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import type { EnvironmentConfig } from "../config/config.interface";
import { KvCacheService } from "../kv/kv-cache.service";
import { sanitizeForLog } from "../common/utils/log-redact.util";
import type {
  SkydropxEnvironment,
  SkydropxRawQuotation,
  SkydropxRawShipmentResponse,
  SkydropxRawTrackingEvent,
} from "./skydropx.types";

const ALLOWED_SKYDROPX_HOSTS = new Set([
  "pro.skydropx.com",
  "api-pro.skydropx.com",
  "sb-pro.skydropx.com",
]);

const ALLOWED_LABEL_PDF_SUFFIXES = [
  ".skydropx.com",
  ".amazonaws.com",
  ".googleapis.com",
  ".cloudfront.net",
];

const DEFAULT_PROD_API_URL = "https://pro.skydropx.com/api/v1";
const DEFAULT_SANDBOX_API_URL = "https://sb-pro.skydropx.com/api/v1";
const MAX_JSON_RESPONSE_BYTES = 2 * 1024 * 1024; // 2 MiB
const MAX_PDF_RESPONSE_BYTES = 10 * 1024 * 1024; // 10 MiB
const TOKEN_CACHE_KEY = "skydropx:oauth:access_token";
const TOKEN_SAFETY_MARGIN_SECONDS = 120;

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

async function readBoundedBuffer(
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

function extractSkydropxErrorMessage(body: unknown, fallback: string): string {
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

function waitMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

@Injectable()
export class SkydropxHttpClient {
  private readonly logger = new Logger(SkydropxHttpClient.name);
  private memoryToken: { token: string; expiresAtMs: number } | null = null;
  private inflightTokenPromise: Promise<string | null> | null = null;

  constructor(
    private readonly configService: ConfigService<EnvironmentConfig>,
    @Optional() private readonly kvCache?: KvCacheService,
  ) {}

  private isEnvEnabled(): boolean {
    const raw: unknown = this.configService.get("SKYDROPX_ENABLED", {
      infer: true,
    });
    return raw === true || raw === "true";
  }

  private getClientId(): string {
    return (
      this.configService
        .get<string>("SKYDROPX_CLIENT_ID", { infer: true })
        ?.trim() ?? ""
    );
  }

  private getClientSecret(): string {
    return (
      this.configService
        .get<string>("SKYDROPX_CLIENT_SECRET", { infer: true })
        ?.trim() ?? ""
    );
  }

  private getWebhookSecret(): string {
    return (
      this.configService
        .get<string>("SKYDROPX_WEBHOOK_SECRET", { infer: true })
        ?.trim() ?? ""
    );
  }

  private getTimeoutMs(): number {
    const raw: unknown = this.configService.get("SKYDROPX_TIMEOUT_MS", {
      infer: true,
    });
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) return 25_000;
    return Math.min(45_000, Math.max(5_000, Math.trunc(parsed)));
  }

  getEnvironment(): SkydropxEnvironment {
    const raw = this.configService.get<string>("SKYDROPX_ENV", {
      infer: true,
    });
    return raw === "sandbox" ? "sandbox" : "production";
  }

  getBaseUrl(): string {
    const envMode = this.getEnvironment();
    const fallback =
      envMode === "sandbox" ? DEFAULT_SANDBOX_API_URL : DEFAULT_PROD_API_URL;
    const raw =
      this.configService
        .get<string>("SKYDROPX_API_URL", { infer: true })
        ?.trim() || fallback;
    return validateSafeSkydropxBaseUrl(raw);
  }

  getCredentialStatus() {
    const baseUrl = this.getBaseUrl();
    const parsed = new URL(baseUrl);
    return {
      envEnabled: this.isEnvEnabled(),
      hasClientId: Boolean(this.getClientId()),
      hasClientSecret: Boolean(this.getClientSecret()),
      hasWebhookSecret: Boolean(this.getWebhookSecret()),
      envMode: this.getEnvironment(),
      apiHost: parsed.hostname,
    };
  }

  isConfigured(): boolean {
    return (
      this.isEnvEnabled() &&
      Boolean(this.getClientId()) &&
      Boolean(this.getClientSecret())
    );
  }

  private async fetchOAuthAccessToken(
    forceRefresh = false,
  ): Promise<string | null> {
    const now = Date.now();
    if (
      !forceRefresh &&
      this.memoryToken &&
      this.memoryToken.expiresAtMs > now + 30_000
    ) {
      return this.memoryToken.token;
    }

    if (!forceRefresh && this.kvCache) {
      const cached = await this.kvCache
        .get<{ token: string; expiresAtMs: number }>(TOKEN_CACHE_KEY, true)
        .catch(() => null);
      if (cached?.token && cached.expiresAtMs > now + 30_000) {
        this.memoryToken = cached;
        return cached.token;
      }
    }

    if (this.inflightTokenPromise) {
      return this.inflightTokenPromise;
    }

    this.inflightTokenPromise = this.exchangeClientCredentials().finally(() => {
      this.inflightTokenPromise = null;
    });
    return this.inflightTokenPromise;
  }

  private async exchangeClientCredentials(): Promise<string | null> {
    const clientId = this.getClientId();
    const clientSecret = this.getClientSecret();
    if (!clientId || !clientSecret) return null;

    const tokenUrl = `${this.getBaseUrl()}/oauth/token`;
    try {
      const res = await fetch(tokenUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({
          grant_type: "client_credentials",
          client_id: clientId,
          client_secret: clientSecret,
        }),
        redirect: "manual",
        signal: AbortSignal.timeout(this.getTimeoutMs()),
      });

      if (res.status >= 300 && res.status < 400) {
        this.logger.warn(
          `Skydropx OAuth token endpoint returned unexpected redirect (${res.status}) — blocked`,
        );
        return null;
      }

      const buf = await readBoundedBuffer(res, 64 * 1024);
      if (!res.ok) {
        this.logger.warn(
          `Skydropx OAuth token exchange failed with status ${res.status}`,
        );
        return null;
      }

      const parsed = JSON.parse(buf.toString("utf8")) as {
        access_token?: string;
        expires_in?: number;
      };
      if (!parsed.access_token || typeof parsed.access_token !== "string") {
        this.logger.warn("Skydropx OAuth response missing access_token");
        return null;
      }

      const expiresInSec =
        typeof parsed.expires_in === "number" && parsed.expires_in > 300
          ? parsed.expires_in
          : 7200;
      const ttlSeconds = Math.max(
        60,
        expiresInSec - TOKEN_SAFETY_MARGIN_SECONDS,
      );
      const entry = {
        token: parsed.access_token,
        expiresAtMs: Date.now() + ttlSeconds * 1000,
      };
      this.memoryToken = entry;
      if (this.kvCache) {
        await this.kvCache
          .set(TOKEN_CACHE_KEY, entry, ttlSeconds, true)
          .catch(() => {});
      }
      return entry.token;
    } catch (err: unknown) {
      this.logger.warn(
        `Skydropx OAuth token error: ${sanitizeForLog(err instanceof Error ? err.message : String(err))}`,
      );
      return null;
    }
  }

  private classifyError(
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
        message:
          rawMsg || "Credenciales de Skydropx rechazadas o sin permisos.",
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

  private async invalidateCachedAccessToken(): Promise<void> {
    this.memoryToken = null;
    if (this.kvCache) {
      await this.kvCache.delete(TOKEN_CACHE_KEY, true).catch(() => {});
    }
  }

  private buildRequestHeaders(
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

  private isRetryableGetStatus(
    method: string,
    attempt: number,
    maxAttempts: number,
    status: number,
  ): boolean {
    if (method !== "GET" || attempt >= maxAttempts) return false;
    return status === 429 || status === 502 || status === 503 || status === 504;
  }

  private async readParsedJsonResponse(res: Response): Promise<unknown> {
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

  private async executeSingleJsonAttempt<T>(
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
  ): Promise<
    | { action: "return"; result: SkydropxHttpResult<T> }
    | { action: "retry"; refreshedToken: boolean; consumeAttempt: boolean }
  > {
    const token = await this.fetchOAuthAccessToken(refreshedToken);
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

    const headers = this.buildRequestHeaders(
      token,
      params.body !== undefined,
      params.idempotencyKey,
    );

    try {
      const res = await fetch(fullUrl, {
        method: params.method,
        headers,
        body:
          params.body !== undefined ? JSON.stringify(params.body) : undefined,
        redirect: "manual",
        signal: AbortSignal.timeout(this.getTimeoutMs()),
      });

      if (res.status >= 300 && res.status < 400) {
        this.logger.warn(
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
        await this.invalidateCachedAccessToken();
        const retryToken = await this.fetchOAuthAccessToken(true);
        if (retryToken) {
          return {
            action: "retry",
            refreshedToken: true,
            consumeAttempt: false,
          };
        }
      }

      if (
        this.isRetryableGetStatus(
          params.method,
          attempt,
          maxAttempts,
          res.status,
        )
      ) {
        await waitMs(500);
        return { action: "retry", refreshedToken, consumeAttempt: true };
      }

      const parsed = await this.readParsedJsonResponse(res);
      if (!res.ok) {
        this.logger.warn(
          `Skydropx API ${params.method} ${safePath} returned ${res.status}`,
        );
        return {
          action: "return",
          result: this.classifyError(res.status, parsed),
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
      this.logger.warn(
        `Skydropx API ${params.method} ${safePath} failed: ${msg}`,
      );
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

  async requestJson<T>(params: {
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
    path: string;
    body?: unknown;
    idempotencyKey?: string;
    allowRetryOnGet?: boolean;
  }): Promise<SkydropxHttpResult<T>> {
    if (!this.isConfigured()) {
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
    const fullUrl = `${this.getBaseUrl()}${normalizedPath}`;
    const safePath = sanitizeForLog(normalizedPath.split("?")[0]);
    const maxAttempts =
      params.method === "GET" && params.allowRetryOnGet !== false ? 2 : 1;

    let refreshedToken = false;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const outcome:
        | { action: "return"; result: SkydropxHttpResult<T> }
        | {
            action: "retry";
            refreshedToken: boolean;
            consumeAttempt: boolean;
          } = await this.executeSingleJsonAttempt<T>(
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

  // ── Quotations ──────────────────────────────────────────────────────

  async createQuotation(
    quotationPayload: Record<string, unknown>,
  ): Promise<SkydropxHttpResult<SkydropxRawQuotation>> {
    return this.requestJson<SkydropxRawQuotation>({
      method: "POST",
      path: "/quotations",
      body: { quotation: quotationPayload },
    });
  }

  async getQuotation(
    quotationId: string,
  ): Promise<SkydropxHttpResult<SkydropxRawQuotation>> {
    return this.requestJson<SkydropxRawQuotation>({
      method: "GET",
      path: `/quotations/${encodeURIComponent(quotationId.trim())}`,
    });
  }

  async createAndPollQuotation(
    quotationPayload: Record<string, unknown>,
    maxWaitMs = 15_000,
  ): Promise<SkydropxHttpResult<SkydropxRawQuotation>> {
    const initial = await this.createQuotation(quotationPayload);
    if (!initial.ok) return initial;

    let current = initial.data;
    if (current.is_completed || !current.id) {
      return initial;
    }

    const quotationId = current.id;
    const deadline = Date.now() + Math.min(25_000, Math.max(3_000, maxWaitMs));
    while (!current.is_completed && Date.now() < deadline) {
      await waitMs(1500);
      const polled = await this.getQuotation(quotationId);
      if (!polled.ok) {
        return { ok: true, status: initial.status, data: current };
      }
      current = polled.data;
    }
    return { ok: true, status: initial.status, data: current };
  }

  // ── Shipments & Labels ──────────────────────────────────────────────

  async createShipment(
    shipmentPayload: Record<string, unknown>,
    idempotencyKey?: string,
  ): Promise<SkydropxHttpResult<SkydropxRawShipmentResponse>> {
    return this.requestJson<SkydropxRawShipmentResponse>({
      method: "POST",
      path: "/shipments",
      body: { shipment: shipmentPayload },
      idempotencyKey,
    });
  }

  async getShipment(
    shipmentId: string,
  ): Promise<SkydropxHttpResult<SkydropxRawShipmentResponse>> {
    return this.requestJson<SkydropxRawShipmentResponse>({
      method: "GET",
      path: `/shipments/${encodeURIComponent(shipmentId.trim())}`,
    });
  }

  async cancelShipment(
    shipmentId: string,
    reason: string,
    idempotencyKey?: string,
  ): Promise<SkydropxHttpResult<Record<string, unknown>>> {
    return this.requestJson<Record<string, unknown>>({
      method: "POST",
      path: `/shipments/${encodeURIComponent(shipmentId.trim())}/cancellations`,
      body: { reason: reason.slice(0, 300) },
      idempotencyKey,
    });
  }

  async trackShipment(
    carrierName: string,
    trackingNumber: string,
  ): Promise<
    SkydropxHttpResult<{
      data?:
        | SkydropxRawTrackingEvent[]
        | {
            current_status?: string;
            tracking_events?: SkydropxRawTrackingEvent[];
          };
    }>
  > {
    const qs = new URLSearchParams({
      carrier_name: carrierName.trim(),
      tracking_number: trackingNumber.trim(),
    });
    return this.requestJson({
      method: "GET",
      path: `/shipments/tracking?${qs.toString()}`,
    });
  }

  // ── E-Commerce Orders ───────────────────────────────────────────────

  async createOrder(
    orderPayload: Record<string, unknown>,
    idempotencyKey?: string,
  ): Promise<SkydropxHttpResult<{ data?: { id?: string } }>> {
    return this.requestJson({
      method: "POST",
      path: "/orders",
      body: { order: orderPayload },
      idempotencyKey,
    });
  }

  // ── Pickups ─────────────────────────────────────────────────────────

  async getPickupCoverage(
    shipmentId: string,
  ): Promise<SkydropxHttpResult<Record<string, unknown>>> {
    const qs = new URLSearchParams({ shipment_id: shipmentId.trim() });
    return this.requestJson({
      method: "GET",
      path: `/pickups/coverage?${qs.toString()}`,
    });
  }

  async schedulePickup(
    pickupPayload: Record<string, unknown>,
  ): Promise<SkydropxHttpResult<Record<string, unknown>>> {
    return this.requestJson({
      method: "POST",
      path: "/pickups",
      body: pickupPayload,
    });
  }

  // ── Origin Address Templates, Carriers, Credits & Catalogs ──────────

  async listAddressTemplates(): Promise<
    SkydropxHttpResult<{ data?: Array<Record<string, unknown>> }>
  > {
    return this.requestJson({
      method: "GET",
      path: "/address_templates?per_page=20",
    });
  }

  async createAddressTemplate(
    payload: Record<string, unknown>,
  ): Promise<SkydropxHttpResult<{ data?: { id?: string } }>> {
    return this.requestJson({
      method: "POST",
      path: "/address_templates",
      body: payload,
    });
  }

  async verifyAddressByCarriers(
    templateId: string,
    carriers: string[],
  ): Promise<SkydropxHttpResult<Record<string, unknown>>> {
    return this.requestJson({
      method: "POST",
      path: `/address_templates/${encodeURIComponent(templateId.trim())}/verifications`,
      body: { carriers },
    });
  }

  async listCarrierServices(): Promise<
    SkydropxHttpResult<{ data?: Array<Record<string, unknown>> }>
  > {
    return this.requestJson({
      method: "GET",
      path: "/carrier_services?per_page=20",
    });
  }

  async getCredits(): Promise<
    SkydropxHttpResult<{
      data?: { balance?: number; currency?: string };
      meta?: { country_code?: string };
    }>
  > {
    return this.requestJson({
      method: "GET",
      path: "/credits",
    });
  }

  async lookupPostalCode(
    postalCode: string,
    countryCode = "CO",
  ): Promise<
    SkydropxHttpResult<{
      data?: Array<{
        place?: string;
        area_level1?: string;
        area_level2?: string;
        area_level3?: string;
        postal_code?: string;
        display_name?: string;
      }>;
    }>
  > {
    const qs = new URLSearchParams({
      postal_code: postalCode.replace(/\D/g, ""),
      country_code: countryCode.toUpperCase(),
    });
    return this.requestJson({
      method: "GET",
      path: `/postal_codes?${qs.toString()}`,
    });
  }

  async listPackagings(
    name?: string,
  ): Promise<
    SkydropxHttpResult<{ data?: Array<{ code: string; name: string }> }>
  > {
    const qs = new URLSearchParams({ per_page: "20" });
    if (name?.trim()) qs.set("name", name.trim());
    return this.requestJson({
      method: "GET",
      path: `/packagings?${qs.toString()}`,
    });
  }

  async listConsignmentNotes(description?: string): Promise<
    SkydropxHttpResult<{
      data?: Array<{ consignment_note: string; description: string }>;
    }>
  > {
    const qs = new URLSearchParams({ per_page: "20" });
    if (description?.trim()) qs.set("description", description.trim());
    return this.requestJson({
      method: "GET",
      path: `/consignment_notes?${qs.toString()}`,
    });
  }

  /**
   * Secure SSRF-hardened label PDF fetcher.
   * Only downloads HTTPS URLs from verified Skydropx/cloud storage hosts,
   * rejects redirects, enforces 10 MiB cap, and checks `%PDF-` magic bytes.
   */
  async downloadLabelPdf(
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
        signal: AbortSignal.timeout(this.getTimeoutMs()),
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
          message:
            "El archivo recibido desde el proveedor no es un PDF válido.",
        };
      }
      return { ok: true, buffer };
    } catch (err: unknown) {
      this.logger.warn(
        `Failed to proxy Skydropx label PDF: ${sanitizeForLog(err instanceof Error ? err.message : String(err))}`,
      );
      return {
        ok: false,
        message: "Error de red descargando la guía PDF desde Skydropx.",
      };
    }
  }
}
