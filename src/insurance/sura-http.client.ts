import { Injectable, Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import type { EnvironmentConfig } from "../config/config.interface";
import { sanitizeForLog } from "../common/utils/log-redact.util";
import type {
  SuraIssuanceStatusResponse,
  SuraIssueRequestPayload,
  SuraModality,
  SuraProcessResultResponse,
  SuraQuotePlanNode,
  SuraQuoteRequestPayload,
  SuraSearchQuotationPayload,
} from "./sura.types";
import {
  classifySuraHttpError,
  MODALITY_QUOTE_PATH,
  validateSafeSuraBaseUrl,
  type SuraHttpResult,
} from "./sura-http.helper";

export { validateSafeSuraBaseUrl };
export type { SuraHttpFailureKind } from "./sura-http.helper";
export type { SuraHttpResult };

@Injectable()
export class SuraHttpClient {
  private readonly logger = new Logger(SuraHttpClient.name);

  constructor(
    private readonly configService: ConfigService<EnvironmentConfig>,
  ) {}

  private getEnvEnabled(): boolean {
    const raw: unknown = this.configService.get("SURA_ENABLED", {
      infer: true,
    });
    return raw === true || raw === "true";
  }

  private getQuoteApiKey(): string {
    return (
      this.configService.get<string>("SURA_API_KEY", { infer: true })?.trim() ??
      ""
    );
  }

  private getIssueApiKey(): string {
    return (
      this.configService
        .get<string>("SURA_ISSUE_API_KEY", { infer: true })
        ?.trim() || this.getQuoteApiKey()
    );
  }

  private getTimeoutMs(): number {
    const raw: unknown = this.configService.get("SURA_TIMEOUT_MS", {
      infer: true,
    });
    return typeof raw === "number" && Number.isFinite(raw) ? raw : 25_000;
  }

  private getQuoteBaseUrl(): string {
    const raw =
      this.configService.get<string>("SURA_QUOTE_API_URL", { infer: true }) ??
      "https://api.labsura.com/apicotizacionmovilidad/v1";
    return validateSafeSuraBaseUrl(raw);
  }

  private getIssueBaseUrl(): string {
    const raw =
      this.configService.get<string>("SURA_ISSUE_API_URL", { infer: true }) ??
      "https://api.labsura.com/apiexpedicionmovilidad/v1";
    return validateSafeSuraBaseUrl(raw);
  }

  getCredentialStatus(): {
    envEnabled: boolean;
    hasQuoteApiKey: boolean;
    hasIssueApiKey: boolean;
    envMode: "lab" | "production";
    quoteHost: string;
    issueHost: string;
  } {
    const quoteUrl = new URL(this.getQuoteBaseUrl());
    const issueUrl = new URL(this.getIssueBaseUrl());
    const rawEnvMode = this.configService.get<string>("SURA_ENV", {
      infer: true,
    });
    const envMode: "lab" | "production" =
      rawEnvMode === "production" ? "production" : "lab";
    return {
      envEnabled: this.getEnvEnabled(),
      hasQuoteApiKey: Boolean(this.getQuoteApiKey()),
      hasIssueApiKey: Boolean(this.getIssueApiKey()),
      envMode,
      quoteHost: quoteUrl.hostname,
      issueHost: issueUrl.hostname,
    };
  }

  private async requestJson<T>(params: {
    baseUrl: string;
    path: string;
    method: "GET" | "POST";
    apiKey: string;
    body?: unknown;
  }): Promise<SuraHttpResult<T>> {
    if (!this.getEnvEnabled() || !params.apiKey) {
      return {
        ok: false,
        kind: "not_configured",
        status: 503,
        requestId: null,
        message:
          "La integración con Seguros SURA no se encuentra habilitada o no cuenta con credenciales activas.",
      };
    }

    const fullUrl = `${validateSafeSuraBaseUrl(params.baseUrl)}${params.path}`;
    const headers: Record<string, string> = {
      Accept: "application/json",
      "x-apikey": params.apiKey,
    };
    if (params.method === "POST") {
      headers["Content-Type"] = "application/json";
    }

    try {
      const response = await fetch(fullUrl, {
        method: params.method,
        headers,
        body:
          params.method === "POST" ? JSON.stringify(params.body) : undefined,
        redirect: "manual",
        signal: AbortSignal.timeout(this.getTimeoutMs()),
      });

      const requestId = response.headers.get("x-request-id");
      const rawText = await response.text();
      let parsed: unknown = null;
      if (rawText.trim()) {
        try {
          parsed = JSON.parse(rawText);
        } catch {
          parsed = { mensaje: rawText.slice(0, 300) };
        }
      }

      if (response.status >= 300 && response.status < 400) {
        return {
          ok: false,
          kind: "upstream_error",
          status: 502,
          requestId,
          message: "Respuesta de redirección inesperada desde SURA.",
        };
      }

      if (!response.ok) {
        return classifySuraHttpError(response.status, parsed, requestId);
      }

      return {
        ok: true,
        status: response.status,
        requestId,
        data: parsed as T,
      };
    } catch (err: unknown) {
      const safeMsg = sanitizeForLog(
        err instanceof Error ? err.message : String(err),
      );
      this.logger.warn(
        `SURA HTTP error on ${params.method} ${params.path}: ${safeMsg}`,
      );
      return {
        ok: false,
        kind: "upstream_error",
        status: 504,
        requestId: null,
        message:
          "Tiempo de espera agotado o error de conectividad con Seguros SURA.",
      };
    }
  }

  async requestQuote(
    modality: SuraModality,
    payload: SuraQuoteRequestPayload,
  ): Promise<SuraHttpResult<SuraQuotePlanNode[]>> {
    return this.requestJson<SuraQuotePlanNode[]>({
      baseUrl: this.getQuoteBaseUrl(),
      path: MODALITY_QUOTE_PATH[modality],
      method: "POST",
      apiKey: this.getQuoteApiKey(),
      body: payload,
    });
  }

  async searchQuotation(
    payload: SuraSearchQuotationPayload,
  ): Promise<SuraHttpResult<SuraQuotePlanNode[]>> {
    return this.requestJson<SuraQuotePlanNode[]>({
      baseUrl: this.getQuoteBaseUrl(),
      path: "/cotizacion/consulta",
      method: "POST",
      apiKey: this.getQuoteApiKey(),
      body: payload,
    });
  }

  async issuePolicy(
    payload: SuraIssueRequestPayload,
  ): Promise<SuraHttpResult<SuraProcessResultResponse>> {
    return this.requestJson<SuraProcessResultResponse>({
      baseUrl: this.getIssueBaseUrl(),
      path: "/expedir",
      method: "POST",
      apiKey: this.getIssueApiKey(),
      body: payload,
    });
  }

  async getIssuanceStatus(
    numeroCotizacion: string,
  ): Promise<SuraHttpResult<SuraIssuanceStatusResponse>> {
    const safeId = encodeURIComponent(numeroCotizacion.trim());
    return this.requestJson<SuraIssuanceStatusResponse>({
      baseUrl: this.getIssueBaseUrl(),
      path: `/expedicion/consulta/${safeId}`,
      method: "GET",
      apiKey: this.getIssueApiKey(),
    });
  }
}
