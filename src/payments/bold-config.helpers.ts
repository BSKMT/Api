import * as crypto from "node:crypto";
import { BadRequestException } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import type { EnvironmentConfig } from "../config/config.interface";

/**
 * Single official Bold Payments API origin for both production and sandbox
 * (Bold distinguishes environments solely by production vs. test API keys).
 */
export const BOLD_API_BASE_URL = "https://payments.api.bold.co";

export const BOLD_ALLOWED_HOSTS = new Set<string>([
  "payments.api.bold.co",
  "integrations.api.bold.co",
]);

export const BOLD_MIN_AMOUNT_COP = 1_000;
export const BOLD_MAX_DESCRIPTION_LENGTH = 100;
export const BOLD_FETCH_TIMEOUT_MS = 10_000;
export const MAX_BOLD_RESPONSE_BYTES = 1_048_576; // 1 MiB
export const BOLD_ORDER_ID_REGEX = /^[A-Za-z0-9_-]{1,60}$/;
export const BOLD_HEX_SIGNATURE_REGEX = /^[0-9a-f]{64}$/;

const URL_STRIP_REGEX = /(?:https?:\/\/|www\.)\S+/gi;
const WHITESPACE_COLLAPSE_REGEX = /\s+/g;

export interface BoldCheckoutConfig {
  apiKey: string;
  publicKey: string;
  environment: string;
  baseUrl: string;
  referenceId: string;
  description: string;
  amount: number;
  currency: "COP";
  integritySignature: string;
}

export function resolveBoldEnvironment(
  configService: ConfigService<EnvironmentConfig>,
): string {
  return (
    configService
      .get<string>("BOLD_ENVIRONMENT", { infer: true })
      ?.trim()
      .toLowerCase() || "sandbox"
  );
}

export function resolveBoldIdentityKey(
  configService: ConfigService<EnvironmentConfig>,
): string {
  const identity = configService
    .get<string>("BOLD_IDENTITY_KEY", { infer: true })
    ?.trim();
  if (identity) return identity;
  return (
    configService.get<string>("BOLD_PUBLIC_KEY", { infer: true })?.trim() ?? ""
  );
}

export function resolveBoldPublicKey(
  configService: ConfigService<EnvironmentConfig>,
): string {
  return resolveBoldIdentityKey(configService);
}

export function resolveBoldSecretKey(
  configService: ConfigService<EnvironmentConfig>,
): string {
  return (
    configService.get<string>("BOLD_SECRET_KEY", { infer: true })?.trim() ?? ""
  );
}

/**
 * Sanitizes payment descriptions according to official Bold Checkout rules:
 * - 2 to 100 characters
 * - Must NOT contain URLs
 */
export function sanitizeBoldDescription(raw: string | undefined): string {
  const cleaned = (raw ?? "")
    .replaceAll(URL_STRIP_REGEX, "")
    .replaceAll(WHITESPACE_COLLAPSE_REGEX, " ")
    .trim()
    .slice(0, BOLD_MAX_DESCRIPTION_LENGTH)
    .trim();

  if (cleaned.length < 2) {
    return "Pago BSK Motorcycle Team";
  }
  return cleaned;
}

/**
 * Validates and rounds Bold COP checkout amounts to safe integers >= 1000 COP.
 */
export function normalizeBoldAmount(amount: number): number {
  if (!Number.isFinite(amount)) {
    throw new BadRequestException("Monto de pago inválido");
  }
  const rounded = Math.round(amount);
  if (rounded < BOLD_MIN_AMOUNT_COP) {
    throw new BadRequestException(
      `El monto mínimo para pagos con Bold es $${BOLD_MIN_AMOUNT_COP.toLocaleString("es-CO")} COP`,
    );
  }
  return rounded;
}

/**
 * Enforces Bold order-id rules: 1..60 characters matching [A-Za-z0-9_-].
 */
export function assertValidBoldOrderId(orderId: string): string {
  const trimmed = orderId.trim();
  if (!BOLD_ORDER_ID_REGEX.test(trimmed)) {
    throw new BadRequestException("Referencia de orden Bold inválida");
  }
  return trimmed;
}

export function redactBoldSecrets(message: string, secrets: string[]): string {
  let sanitized = message;
  for (const secret of secrets) {
    const trimmed = secret.trim();
    if (trimmed.length >= 6) {
      sanitized = sanitized.split(trimmed).join("[REDACTED]");
    }
  }
  return sanitized.replaceAll(/x-api-key\s+\S+/gi, "x-api-key [REDACTED]");
}

/**
 * Generates Bold Checkout SHA-256 integrity signature:
 * SHA256(orderId + amount + currency + secretKey)
 */
export function generateBoldIntegritySignatureShared(
  configService: ConfigService<EnvironmentConfig>,
  orderId: string,
  amount: number,
  currency = "COP",
): string {
  const secretKey = resolveBoldSecretKey(configService);
  if (!secretKey) {
    throw new BadRequestException("BOLD_SECRET_KEY not configured");
  }
  const safeOrderId = assertValidBoldOrderId(orderId);
  const safeAmount = normalizeBoldAmount(amount);
  const safeCurrency = currency.trim().toUpperCase();
  const concatenated = `${safeOrderId}${safeAmount}${safeCurrency}${secretKey}`;
  return crypto.createHash("sha256").update(concatenated).digest("hex");
}

export function buildBoldCheckoutConfig(
  configService: ConfigService<EnvironmentConfig>,
  reference: string,
  amount: number,
  description: string,
): BoldCheckoutConfig {
  const safeReference = assertValidBoldOrderId(reference);
  const safeAmount = normalizeBoldAmount(amount);
  const safeDescription = sanitizeBoldDescription(description);
  const boldPublicKey = resolveBoldPublicKey(configService);
  const boldEnvironment = resolveBoldEnvironment(configService);

  return {
    apiKey: boldPublicKey,
    publicKey: boldPublicKey,
    environment: boldEnvironment,
    baseUrl: BOLD_API_BASE_URL,
    referenceId: safeReference,
    description: safeDescription,
    amount: safeAmount,
    currency: "COP",
    integritySignature: generateBoldIntegritySignatureShared(
      configService,
      safeReference,
      safeAmount,
      "COP",
    ),
  };
}
