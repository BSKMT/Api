import { Injectable, Logger, Optional } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import type { EnvironmentConfig } from "../config/config.interface";
import { KvCacheService } from "../kv/kv-cache.service";
import type {
  SkydropxEnvironment,
  SkydropxRawQuotation,
  SkydropxRawShipmentResponse,
} from "./skydropx.types";
import {
  DEFAULT_PROD_API_URL,
  DEFAULT_SANDBOX_API_URL,
  validateSafeSkydropxBaseUrl,
  type SkydropxHttpResult,
} from "./skydropx-http.helpers";
import type {
  SkydropxTokenState,
  SkydropxTransportContext,
} from "./skydropx-oauth.helpers";
import {
  downloadSkydropxLabelPdf,
  executeSkydropxJsonRequest,
  pollSkydropxQuotation,
  type SkydropxConsignmentNotesResponse,
  type SkydropxCreditsResponse,
  type SkydropxPackagingsResponse,
  type SkydropxPostalLookupResponse,
  type SkydropxTrackResponse,
} from "./skydropx-http-transport.helpers";

export {
  isAllowedLabelPdfUrl,
  isAllowedSkydropxHost,
  validateSafeSkydropxBaseUrl,
  type SkydropxHttpFailureKind,
  type SkydropxHttpResult,
} from "./skydropx-http.helpers";

@Injectable()
export class SkydropxHttpClient {
  private readonly logger = new Logger(SkydropxHttpClient.name);
  private readonly tokenState: SkydropxTokenState = {
    memoryToken: null,
    inflightTokenPromise: null,
  };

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

  private getSecretConfig(
    key:
      | "SKYDROPX_CLIENT_ID"
      | "SKYDROPX_CLIENT_SECRET"
      | "SKYDROPX_WEBHOOK_SECRET",
  ): string {
    return this.configService.get<string>(key, { infer: true })?.trim() ?? "";
  }

  private getTimeoutMs(): number {
    const raw: unknown = this.configService.get("SKYDROPX_TIMEOUT_MS", {
      infer: true,
    });
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) return 25_000;
    return Math.min(45_000, Math.max(5_000, Math.trunc(parsed)));
  }

  private getTransportContext(): SkydropxTransportContext {
    return {
      logger: this.logger,
      kvCache: this.kvCache,
      tokenState: this.tokenState,
      getClientId: () => this.getSecretConfig("SKYDROPX_CLIENT_ID"),
      getClientSecret: () => this.getSecretConfig("SKYDROPX_CLIENT_SECRET"),
      getBaseUrl: () => this.getBaseUrl(),
      getTimeoutMs: () => this.getTimeoutMs(),
      isConfigured: () => this.isConfigured(),
    };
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
    const parsed = new URL(this.getBaseUrl());
    return {
      envEnabled: this.isEnvEnabled(),
      hasClientId: Boolean(this.getSecretConfig("SKYDROPX_CLIENT_ID")),
      hasClientSecret: Boolean(this.getSecretConfig("SKYDROPX_CLIENT_SECRET")),
      hasWebhookSecret: Boolean(
        this.getSecretConfig("SKYDROPX_WEBHOOK_SECRET"),
      ),
      envMode: this.getEnvironment(),
      apiHost: parsed.hostname,
    };
  }

  isConfigured(): boolean {
    return (
      this.isEnvEnabled() &&
      Boolean(this.getSecretConfig("SKYDROPX_CLIENT_ID")) &&
      Boolean(this.getSecretConfig("SKYDROPX_CLIENT_SECRET"))
    );
  }

  async requestJson<T>(params: {
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
    path: string;
    body?: unknown;
    idempotencyKey?: string;
    allowRetryOnGet?: boolean;
  }): Promise<SkydropxHttpResult<T>> {
    return executeSkydropxJsonRequest<T>(this.getTransportContext(), params);
  }

  createQuotation(
    quotationPayload: Record<string, unknown>,
  ): Promise<SkydropxHttpResult<SkydropxRawQuotation>> {
    return this.requestJson({
      method: "POST",
      path: "/quotations",
      body: { quotation: quotationPayload },
    });
  }

  getQuotation(
    quotationId: string,
  ): Promise<SkydropxHttpResult<SkydropxRawQuotation>> {
    return this.requestJson({
      method: "GET",
      path: `/quotations/${encodeURIComponent(quotationId.trim())}`,
    });
  }

  createAndPollQuotation(
    quotationPayload: Record<string, unknown>,
    maxWaitMs = 15_000,
  ): Promise<SkydropxHttpResult<SkydropxRawQuotation>> {
    return pollSkydropxQuotation(
      () => this.createQuotation(quotationPayload),
      (id) => this.getQuotation(id),
      maxWaitMs,
    );
  }

  createShipment(
    shipmentPayload: Record<string, unknown>,
    idempotencyKey?: string,
  ): Promise<SkydropxHttpResult<SkydropxRawShipmentResponse>> {
    return this.requestJson({
      method: "POST",
      path: "/shipments",
      body: { shipment: shipmentPayload },
      idempotencyKey,
    });
  }

  getShipment(
    shipmentId: string,
  ): Promise<SkydropxHttpResult<SkydropxRawShipmentResponse>> {
    return this.requestJson({
      method: "GET",
      path: `/shipments/${encodeURIComponent(shipmentId.trim())}`,
    });
  }

  cancelShipment(
    shipmentId: string,
    reason: string,
    idempotencyKey?: string,
  ): Promise<SkydropxHttpResult<Record<string, unknown>>> {
    return this.requestJson({
      method: "POST",
      path: `/shipments/${encodeURIComponent(shipmentId.trim())}/cancellations`,
      body: { reason: reason.slice(0, 300) },
      idempotencyKey,
    });
  }

  trackShipment(
    carrierName: string,
    trackingNumber: string,
  ): Promise<SkydropxHttpResult<SkydropxTrackResponse>> {
    const qs = new URLSearchParams({
      carrier_name: carrierName.trim(),
      tracking_number: trackingNumber.trim(),
    });
    return this.requestJson({
      method: "GET",
      path: `/shipments/tracking?${qs.toString()}`,
    });
  }

  createOrder(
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

  getPickupCoverage(
    shipmentId: string,
  ): Promise<SkydropxHttpResult<Record<string, unknown>>> {
    const qs = new URLSearchParams({ shipment_id: shipmentId.trim() });
    return this.requestJson({
      method: "GET",
      path: `/pickups/coverage?${qs.toString()}`,
    });
  }

  schedulePickup(
    pickupPayload: Record<string, unknown>,
  ): Promise<SkydropxHttpResult<Record<string, unknown>>> {
    return this.requestJson({
      method: "POST",
      path: "/pickups",
      body: pickupPayload,
    });
  }

  listAddressTemplates(): Promise<
    SkydropxHttpResult<{ data?: Array<Record<string, unknown>> }>
  > {
    return this.requestJson({
      method: "GET",
      path: "/address_templates?per_page=20",
    });
  }

  createAddressTemplate(
    payload: Record<string, unknown>,
  ): Promise<SkydropxHttpResult<{ data?: { id?: string } }>> {
    return this.requestJson({
      method: "POST",
      path: "/address_templates",
      body: payload,
    });
  }

  verifyAddressByCarriers(
    templateId: string,
    carriers: string[],
  ): Promise<SkydropxHttpResult<Record<string, unknown>>> {
    return this.requestJson({
      method: "POST",
      path: `/address_templates/${encodeURIComponent(templateId.trim())}/verifications`,
      body: { carriers },
    });
  }

  listCarrierServices(): Promise<
    SkydropxHttpResult<{ data?: Array<Record<string, unknown>> }>
  > {
    return this.requestJson({
      method: "GET",
      path: "/carrier_services?per_page=20",
    });
  }

  getCredits(): Promise<SkydropxHttpResult<SkydropxCreditsResponse>> {
    return this.requestJson({ method: "GET", path: "/credits" });
  }

  lookupPostalCode(
    postalCode: string,
    countryCode = "CO",
  ): Promise<SkydropxHttpResult<SkydropxPostalLookupResponse>> {
    const qs = new URLSearchParams({
      postal_code: postalCode.replace(/\D/g, ""),
      country_code: countryCode.toUpperCase(),
    });
    return this.requestJson({
      method: "GET",
      path: `/postal_codes?${qs.toString()}`,
    });
  }

  listPackagings(
    name?: string,
  ): Promise<SkydropxHttpResult<SkydropxPackagingsResponse>> {
    const qs = new URLSearchParams({ per_page: "20" });
    if (name?.trim()) qs.set("name", name.trim());
    return this.requestJson({
      method: "GET",
      path: `/packagings?${qs.toString()}`,
    });
  }

  listConsignmentNotes(
    description?: string,
  ): Promise<SkydropxHttpResult<SkydropxConsignmentNotesResponse>> {
    const qs = new URLSearchParams({ per_page: "20" });
    if (description?.trim()) qs.set("description", description.trim());
    return this.requestJson({
      method: "GET",
      path: `/consignment_notes?${qs.toString()}`,
    });
  }

  downloadLabelPdf(
    labelUrl: string,
  ): Promise<{ ok: true; buffer: Buffer } | { ok: false; message: string }> {
    return downloadSkydropxLabelPdf(this.getTransportContext(), labelUrl);
  }
}
