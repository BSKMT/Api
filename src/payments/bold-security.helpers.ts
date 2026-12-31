import * as crypto from "node:crypto";
import { BadRequestException, Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import type { EnvironmentConfig } from "../config/config.interface";
import {
  AuditSeverity,
  SecurityAuditService,
} from "../common/audit/security-audit.service";
import { maskReference } from "../common/utils/log-redact.util";
import {
  BOLD_HEX_SIGNATURE_REGEX,
  resolveBoldEnvironment,
  resolveBoldSecretKey,
} from "./bold-config.helpers";
import {
  parseBoldAmount,
  parseBoldCurrency,
} from "./bold-webhook-state.helpers";

function timingSafeHexSignatureMatches(
  bodyBase64: string,
  normalizedSignatureHex: string,
  secretKey: string,
): boolean {
  const expectedHex = crypto
    .createHmac("sha256", secretKey)
    .update(bodyBase64)
    .digest("hex");
  const providedBuf = Buffer.from(normalizedSignatureHex, "hex");
  const expectedBuf = Buffer.from(expectedHex, "hex");
  return (
    providedBuf.length === expectedBuf.length &&
    crypto.timingSafeEqual(providedBuf, expectedBuf)
  );
}

function recordInvalidWebhookAudit(
  auditService: SecurityAuditService | undefined,
  path: string,
  reason: string,
): void {
  if (!auditService) return;
  auditService
    .recordEvent({
      requestId: crypto.randomUUID(),
      eventType: "BOLD_WEBHOOK_INVALID_SIGNATURE",
      severity: AuditSeverity.WARN,
      clientIp: "webhook",
      method: "POST",
      path,
      statusCode: 400,
      details: { reason },
    })
    .catch(() => {});
}

export function recordBoldVoidedAudit(
  auditService: SecurityAuditService | undefined,
  path: string,
  reference: string,
  amount: number,
  source: "webhook" | "voucher_sync",
): void {
  if (!auditService) return;
  auditService
    .recordEvent({
      requestId: crypto.randomUUID(),
      eventType: "BOLD_APPROVED_PAYMENT_VOIDED",
      severity: AuditSeverity.CRITICAL,
      clientIp: source,
      method: "POST",
      path,
      statusCode: 200,
      details: {
        reference: maskReference(reference),
        amount,
        source,
      },
    })
    .catch(() => {});
}

/**
 * Verifies Bold `x-bold-signature` header using HMAC-SHA256(base64(rawBody), secretKey).
 * Production strictly requires a non-empty BOLD_SECRET_KEY.
 * Non-production sandbox mode supports Bold's documented empty-secret test webhook button.
 */
export function verifyBoldWebhookSignatureShared(
  configService: ConfigService<EnvironmentConfig>,
  logger: Logger,
  rawBody: Buffer,
  signature: string,
  options?: { auditService?: SecurityAuditService; path?: string },
): void {
  const secretKey = resolveBoldSecretKey(configService);
  const path = options?.path ?? "/api/payments/webhook";

  if (!secretKey) {
    logger.error("BOLD_SECRET_KEY not configured — rejecting webhook");
    recordInvalidWebhookAudit(
      options?.auditService,
      path,
      "missing_secret_key",
    );
    throw new BadRequestException("Webhook secret key not configured");
  }

  const normalizedSig = signature.trim().toLowerCase();
  if (!BOLD_HEX_SIGNATURE_REGEX.test(normalizedSig)) {
    logger.warn("Malformed Bold webhook signature format received");
    recordInvalidWebhookAudit(
      options?.auditService,
      path,
      "malformed_signature_hex",
    );
    throw new BadRequestException("Invalid signature");
  }

  const bodyBase64 = rawBody.toString("base64");
  const matchesConfigured = timingSafeHexSignatureMatches(
    bodyBase64,
    normalizedSig,
    secretKey,
  );
  if (matchesConfigured) {
    return;
  }

  const boldEnv = resolveBoldEnvironment(configService);
  const nodeEnv =
    configService.get<string>("NODE_ENV", { infer: true }) ??
    process.env.NODE_ENV ??
    "development";
  const allowSandboxTestWebhook =
    process.env.BOLD_ALLOW_SANDBOX_TEST_WEBHOOK === "true";

  if (
    allowSandboxTestWebhook &&
    boldEnv !== "production" &&
    nodeEnv !== "production" &&
    timingSafeHexSignatureMatches(bodyBase64, normalizedSig, "")
  ) {
    logger.log("Accepted Bold sandbox test webhook signed with empty secret");
    return;
  }

  logger.warn("Invalid Bold webhook signature received");
  recordInvalidWebhookAudit(options?.auditService, path, "hmac_mismatch");
  throw new BadRequestException("Invalid signature");
}

/**
 * Extracts total amount from Bold GET /v2/payment-voucher/{order_id} response.
 */
export function extractBoldVoucherAmount(
  body: Record<string, unknown>,
): number | undefined {
  return parseBoldAmount(body["amount"] ?? body);
}

export function isBoldAmountOrCurrencyMismatch(
  logger: Logger,
  reference: string,
  expectedAmount: number,
  receivedAmount: number | undefined,
  receivedCurrency: string | undefined,
  sourceLabel: string,
): boolean {
  if (receivedCurrency && receivedCurrency !== "COP") {
    logger.warn(
      `Currency mismatch in ${sourceLabel} for ref ${maskReference(reference)}: expected COP, received ${receivedCurrency}. Skipping approval.`,
    );
    return true;
  }
  if (expectedAmount <= 0) return false;
  if (receivedAmount === undefined) {
    logger.warn(
      `Missing or invalid amount in ${sourceLabel} for ref ${maskReference(reference)}: expected ${expectedAmount}. Skipping approval.`,
    );
    return true;
  }
  if (receivedAmount !== expectedAmount) {
    logger.warn(
      `Amount mismatch in ${sourceLabel} for ref ${maskReference(reference)}: expected ${expectedAmount}, received ${receivedAmount}. Skipping approval.`,
    );
    return true;
  }
  return false;
}

export function isBoldVoucherMismatch(
  logger: Logger,
  reference: string,
  expectedAmount: number,
  body: Record<string, unknown>,
): boolean {
  const bodyRef =
    typeof body["reference_id"] === "string"
      ? body["reference_id"].trim()
      : undefined;
  if (bodyRef && bodyRef !== reference) {
    logger.warn(
      `Reference mismatch in Bold voucher sync: expected ${maskReference(reference)}, received ${maskReference(bodyRef)}. Skipping approval.`,
    );
    return true;
  }
  const voucherAmount = extractBoldVoucherAmount(body);
  const voucherCurrency = parseBoldCurrency(body["amount"] ?? body);
  return isBoldAmountOrCurrencyMismatch(
    logger,
    reference,
    expectedAmount,
    voucherAmount,
    voucherCurrency,
    "Bold voucher sync",
  );
}
