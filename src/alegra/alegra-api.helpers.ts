import { Logger } from "@nestjs/common";
import type { ConfigService } from "@nestjs/config";
import type { EnvironmentConfig } from "../config/config.interface";
import type { KvCacheService } from "../kv/kv-cache.service";
import type {
  AlegraBillingContext,
  AlegraInvoiceResponse,
  AlegraPaymentResponse,
  CreatedInvoiceData,
} from "./alegra.interfaces";
import {
  maskReference,
  maskAmount,
  sanitizeForLog,
} from "../common/utils/log-redact.util";
import { ALEGRA_KV_PREFIX, isValidAlegraId } from "./alegra.constants";
import type {
  AlegraDetailedRequestFn,
  AlegraHttpMethod,
} from "./alegra-http.client";
import {
  discoverDefaultItemId,
  discoverDefaultBankAccountId,
  discoverDefaultSellerId,
  discoverElectronicNumberTemplateId,
  buildInvoicePayload,
  buildPaymentPayload,
} from "./alegra-invoice.helpers";
import {
  classifyAlegraCreateInvoiceError,
  extractInvoiceNumber,
} from "./alegra-api-errors.helpers";

export { classifyAlegraCreateInvoiceError };
export {
  executeEmailInvoice,
  executeGetInvoicePdfDetails,
  executeGetInvoicePdfUrl,
} from "./alegra-api-documents.helpers";

export type AlegraRequestFn = <T>(
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
  path: string,
  body?: unknown,
) => Promise<T | null>;

export interface CreateInvoiceDetailedResult {
  data: CreatedInvoiceData | null;
  errorCode: string | null;
}

export async function executeCreateInvoiceDetailed(
  makeRequest: AlegraRequestFn,
  makeDetailedRequest: AlegraDetailedRequestFn,
  configService: ConfigService<EnvironmentConfig>,
  kvCache: KvCacheService,
  context: AlegraBillingContext,
  contactId: string,
  logger: Logger,
): Promise<CreateInvoiceDetailedResult> {
  const [sellerId, itemId, numberTemplateId] = await Promise.all([
    discoverDefaultSellerId(configService, kvCache, makeRequest, logger),
    discoverDefaultItemId(configService, kvCache, makeRequest, logger),
    discoverElectronicNumberTemplateId(
      configService,
      kvCache,
      makeRequest,
      logger,
    ),
  ]);

  if (!itemId) {
    logger.warn(
      "ALEGRA_ITEM_ID not configured and could not be auto-discovered — cannot create invoice",
    );
    return { data: null, errorCode: "Failed to create invoice: missing item" };
  }

  const payload = buildInvoicePayload(
    context,
    contactId,
    itemId,
    sellerId,
    numberTemplateId,
  );
  const rawIdempotencyKey =
    context.idempotencyKey?.trim() ||
    `bskmt-${context.purpose}-${context.transactionReference}`;
  const safeIdempotencyKey = rawIdempotencyKey
    .replace(/[^A-Za-z0-9._:-]/g, "")
    .slice(0, 200);
  const extraHeaders = safeIdempotencyKey
    ? { "Idempotency-Key": safeIdempotencyKey }
    : undefined;

  const res = await makeDetailedRequest<AlegraInvoiceResponse>(
    "POST",
    "/invoices",
    payload,
    extraHeaders,
  );

  if (!res.ok || !res.data?.id) {
    const errorCode = classifyAlegraCreateInvoiceError(
      res.status,
      res.errorText,
    );
    if (errorCode.includes("INVALID_PRODUCT_KEY")) {
      await kvCache
        .delete(`${ALEGRA_KV_PREFIX}default_item_id`, true)
        .catch(() => {});
      logger.error(
        `Alegra rejected invoice due to invalid UNSPSC productKey on catalog itemId=${sanitizeForLog(itemId)} for ref=${maskReference(context.transactionReference)} (${errorCode}) — update productKey to a valid 8-digit UNSPSC commodity code (not ending in 00) in Alegra`,
      );
    } else {
      logger.warn(
        `Failed to create Alegra invoice for ref=${maskReference(context.transactionReference)} (${errorCode})`,
      );
    }
    return { data: null, errorCode };
  }

  const invoice = res.data;
  const result: CreatedInvoiceData = {
    invoiceId: String(invoice.id),
    invoiceNumber: extractInvoiceNumber(invoice.numberTemplate),
    cufe: invoice.stamp?.cufe ?? null,
    stampStatus: invoice.stamp?.legalStatus ?? null,
  };

  logger.log(
    `Alegra invoice created: ref=${maskReference(context.transactionReference)} invoiceId=${sanitizeForLog(result.invoiceId)} cufe=${result.cufe ? "yes" : "no"}`,
  );
  return { data: result, errorCode: null };
}

export async function executeCreateInvoice(
  makeRequest: AlegraRequestFn,
  configService: ConfigService<EnvironmentConfig>,
  kvCache: KvCacheService,
  context: AlegraBillingContext,
  contactId: string,
  logger: Logger,
): Promise<CreatedInvoiceData | null> {
  const detailed = await executeCreateInvoiceDetailed(
    makeRequest,
    async <T>(method: AlegraHttpMethod, path: string, body?: unknown) => {
      const data = await makeRequest<T>(method, path, body);
      return {
        ok: data !== null,
        status: data !== null ? 200 : 0,
        data,
        errorText: null,
      };
    },
    configService,
    kvCache,
    context,
    contactId,
    logger,
  );
  return detailed.data;
}

const ALEGRA_PAYMENTS_UNSUPPORTED_TTL_SECONDS = 6 * 60 * 60;

export interface ExecuteCreatePaymentDeps {
  makeRequest: AlegraRequestFn;
  makeDetailedRequest?: AlegraDetailedRequestFn;
  configService: ConfigService<EnvironmentConfig>;
  kvCache: KvCacheService;
  logger: Logger;
}

export interface ExecuteCreatePaymentParams {
  invoiceId: string;
  amount: number;
  paymentMethod?: string | null;
}

export async function executeCreatePayment(
  deps: ExecuteCreatePaymentDeps,
  params: ExecuteCreatePaymentParams,
): Promise<string | null> {
  const { makeRequest, makeDetailedRequest, configService, kvCache, logger } =
    deps;
  const { invoiceId, amount, paymentMethod } = params;
  if (amount <= 0 || !isValidAlegraId(invoiceId)) return null;

  const unsupportedKey = `${ALEGRA_KV_PREFIX}payments_plan_unsupported`;
  const planUnsupported = await kvCache
    .get<boolean>(unsupportedKey, true)
    .catch(() => null);
  if (planUnsupported) {
    return null;
  }

  const bankAccountId = await discoverDefaultBankAccountId(
    configService,
    kvCache,
    makeRequest,
    logger,
  );

  if (!bankAccountId) {
    logger.warn(
      "ALEGRA_BANK_ACCOUNT_ID not configured and could not be auto-discovered — payment not recorded",
    );
    return null;
  }

  const payload = buildPaymentPayload(
    invoiceId,
    amount,
    bankAccountId,
    paymentMethod,
  );
  let payment: AlegraPaymentResponse | null;
  if (makeDetailedRequest) {
    const detailed = await makeDetailedRequest<AlegraPaymentResponse>(
      "POST",
      "/payments",
      payload,
    );
    if (detailed.status === 402) {
      await kvCache
        .set(
          unsupportedKey,
          true,
          ALEGRA_PAYMENTS_UNSUPPORTED_TTL_SECONDS,
          true,
        )
        .catch(() => {});
      logger.warn(
        `Alegra POST /payments returned 402 (plan restriction) for invoiceId=${sanitizeForLog(invoiceId)} — invoice remains validly stamped; skipping payment registration for 6h`,
      );
      return null;
    }
    payment = detailed.ok ? detailed.data : null;
  } else {
    payment = await makeRequest<AlegraPaymentResponse>(
      "POST",
      "/payments",
      payload,
    );
  }

  if (!payment?.id) {
    logger.warn(
      `Failed to create Alegra payment for invoiceId=${sanitizeForLog(invoiceId)}`,
    );
    return null;
  }

  logger.log(
    `Alegra payment created: invoiceId=${sanitizeForLog(invoiceId)} paymentId=${sanitizeForLog(String(payment.id))} amount=${maskAmount(amount)}`,
  );
  return String(payment.id);
}
