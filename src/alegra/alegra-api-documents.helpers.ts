import { Logger } from "@nestjs/common";
import type {
  AlegraInvoicePdfDetails,
  AlegraInvoiceResponse,
} from "./alegra.interfaces";
import { maskEmail, sanitizeForLog } from "../common/utils/log-redact.util";
import { isAllowedAlegraPdfUrl, isValidAlegraId } from "./alegra.constants";
import type { AlegraHttpMethod } from "./alegra-http.client";
import { extractInvoiceNumber } from "./alegra-api-errors.helpers";

type AlegraDocumentRequestFn = <T>(
  method: AlegraHttpMethod,
  path: string,
  body?: unknown,
) => Promise<T | null>;

function isValidBasicEmail(value: string): boolean {
  if (!value || value.length > 254) return false;
  for (let i = 0; i < value.length; i++) {
    if (value.codePointAt(i)! <= 32) return false;
  }
  const atIndex = value.indexOf("@");
  if (atIndex <= 0 || atIndex !== value.lastIndexOf("@")) return false;
  const domain = value.slice(atIndex + 1);
  const dotIndex = domain.lastIndexOf(".");
  return dotIndex > 0 && dotIndex < domain.length - 1;
}

export async function executeEmailInvoice(
  makeRequest: AlegraDocumentRequestFn,
  invoiceId: string,
  recipientEmail: string | null | undefined,
  logger: Logger,
): Promise<boolean> {
  if (!isValidAlegraId(invoiceId)) {
    logger.warn("Invalid Alegra invoiceId — skipping email dispatch");
    return false;
  }
  const cleanEmail = recipientEmail?.trim() ?? "";
  if (!isValidBasicEmail(cleanEmail)) {
    logger.warn(
      `Missing or invalid recipient email for Alegra invoiceId=${sanitizeForLog(invoiceId)} — skipping email`,
    );
    return false;
  }

  const encodedId = encodeURIComponent(invoiceId);
  const result = await makeRequest<unknown>(
    "POST",
    `/invoices/${encodedId}/email`,
    {
      emails: [cleanEmail],
    },
  );
  if (result === null) {
    logger.warn(
      `Failed to email Alegra invoiceId=${sanitizeForLog(invoiceId)} to=${maskEmail(cleanEmail)}`,
    );
    return false;
  }
  logger.log(
    `Alegra invoice emailed: invoiceId=${sanitizeForLog(invoiceId)} to=${maskEmail(cleanEmail)}`,
  );
  return true;
}

export async function executeGetInvoicePdfDetails(
  makeRequest: AlegraDocumentRequestFn,
  invoiceId: string,
  logger: Logger,
): Promise<AlegraInvoicePdfDetails | null> {
  if (!isValidAlegraId(invoiceId)) {
    logger.warn("Rejected invalid Alegra invoiceId for PDF retrieval");
    return null;
  }

  const encodedId = encodeURIComponent(invoiceId);
  const invoice = await makeRequest<AlegraInvoiceResponse>(
    "GET",
    `/invoices/${encodedId}?fields=pdf`,
  );
  if (!invoice?.pdf) {
    logger.warn(
      `Failed to get PDF URL for invoiceId=${sanitizeForLog(invoiceId)}`,
    );
    return null;
  }

  if (!isAllowedAlegraPdfUrl(invoice.pdf)) {
    logger.warn(
      `Blocked untrusted PDF URL host returned for invoiceId=${sanitizeForLog(invoiceId)}`,
    );
    return null;
  }

  return {
    pdfUrl: invoice.pdf,
    invoiceNumber: extractInvoiceNumber(invoice.numberTemplate),
    cufe: invoice.stamp?.cufe ?? null,
    stampStatus: invoice.stamp?.legalStatus ?? null,
    status: invoice.status ?? null,
    balance: typeof invoice.balance === "number" ? invoice.balance : null,
  };
}

export async function executeGetInvoicePdfUrl(
  makeRequest: AlegraDocumentRequestFn,
  invoiceId: string,
  logger: Logger,
): Promise<string | null> {
  const details = await executeGetInvoicePdfDetails(
    makeRequest,
    invoiceId,
    logger,
  );
  return details?.pdfUrl ?? null;
}
