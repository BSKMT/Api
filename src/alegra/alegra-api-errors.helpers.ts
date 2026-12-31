import type { AlegraInvoiceResponse } from "./alegra.interfaces";

interface ParsedAlegraError {
  code: number | null;
  message: string;
}

function parseAlegraError(errorText: string | null): ParsedAlegraError {
  if (!errorText) return { code: null, message: "" };
  try {
    const parsed = JSON.parse(errorText) as {
      code?: unknown;
      message?: unknown;
      error?: unknown;
      errors?: unknown;
    };
    const code =
      typeof parsed.code === "number" && Number.isFinite(parsed.code)
        ? parsed.code
        : null;
    const parts: string[] = [];
    if (typeof parsed.message === "string") parts.push(parsed.message);
    if (typeof parsed.error === "string") parts.push(parsed.error);
    if (Array.isArray(parsed.errors)) {
      parts.push(
        parsed.errors
          .map((e) => (typeof e === "string" ? e : JSON.stringify(e)))
          .join("; "),
      );
    }
    return { code, message: parts.join(" ").trim() || errorText };
  } catch {
    return { code: null, message: errorText };
  }
}

function detectValidationErrorTag(message: string): string | null {
  const normalized = message
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
  if (
    normalized.includes("codigo del producto/servicio") ||
    normalized.includes("codigo del producto") ||
    normalized.includes("productkey") ||
    normalized.includes("unspsc") ||
    normalized.includes("standardcode")
  ) {
    return "INVALID_PRODUCT_KEY";
  }
  if (
    normalized.includes("resolucion") ||
    normalized.includes("numeracion") ||
    normalized.includes("numbertemplate")
  ) {
    return "INVALID_NUMBER_TEMPLATE";
  }
  if (
    normalized.includes("identificacion") ||
    normalized.includes("cliente") ||
    normalized.includes("adquirente")
  ) {
    return "INVALID_CLIENT_DATA";
  }
  return null;
}

export function classifyAlegraCreateInvoiceError(
  status: number,
  errorText: string | null,
): string {
  const { code: providerCode, message } = parseAlegraError(errorText);
  if (status === 402 || providerCode === 900) {
    return "ALEGRA_HTTP_402_PLAN_LIMIT";
  }
  if (status === 401 || status === 403) {
    return "ALEGRA_HTTP_AUTH_ERROR";
  }
  if (status === 429) {
    return "ALEGRA_HTTP_429_RATE_LIMIT";
  }
  if (status >= 400) {
    const validationTag = detectValidationErrorTag(message);
    const base =
      providerCode !== null
        ? `ALEGRA_HTTP_${status}_CODE_${providerCode}`
        : `ALEGRA_HTTP_${status}`;
    return validationTag ? `${base}_${validationTag}` : base;
  }
  return "Failed to create invoice";
}

export function extractInvoiceNumber(
  numberTemplate?: AlegraInvoiceResponse["numberTemplate"],
): string | null {
  if (!numberTemplate) return null;
  if (numberTemplate.fullNumber) return numberTemplate.fullNumber;
  if (numberTemplate.prefix) {
    return `${numberTemplate.prefix}${numberTemplate.number ?? ""}`;
  }
  return null;
}
