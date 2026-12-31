import Joi from "joi";

const SURA_ALLOWED_HOSTS = new Set([
  "api.labsura.com",
  "sura.co",
  "segurossura.com.co",
]);

function isAllowedSuraHost(host: string): boolean {
  return (
    SURA_ALLOWED_HOSTS.has(host) ||
    host.endsWith(".labsura.com") ||
    host.endsWith(".sura.co") ||
    host.endsWith(".segurossura.com.co")
  );
}

function validateSuraApiUrl(varName: string) {
  return (value: string): string => {
    const parsed = new URL(value);
    const host = parsed.hostname.toLowerCase();
    const isTestLoopback =
      process.env.NODE_ENV === "test" &&
      (host === "localhost" || host === "127.0.0.1");
    if (parsed.username || parsed.password) {
      throw new Error(`${varName} no puede incluir credenciales embebidas`);
    }
    if (!isTestLoopback && parsed.port && parsed.port !== "443") {
      throw new Error(`${varName} no permite puertos no estándar`);
    }
    if (!isAllowedSuraHost(host) && !isTestLoopback) {
      throw new Error(
        `${varName} debe apuntar únicamente a un dominio oficial de SURA (*.labsura.com, *.sura.co, *.segurossura.com.co)`,
      );
    }
    if (!isTestLoopback && parsed.protocol !== "https:") {
      throw new Error(`${varName} requiere HTTPS obligatorio`);
    }
    return value;
  };
}

function validateSkydropxApiUrl(value: string): string {
  const parsed = new URL(value);
  const host = parsed.hostname.toLowerCase();
  const isTestLoopback =
    process.env.NODE_ENV === "test" &&
    (host === "localhost" || host === "127.0.0.1");
  const isAllowed =
    host === "pro.skydropx.com" ||
    host === "api-pro.skydropx.com" ||
    host === "sb-pro.skydropx.com" ||
    host.endsWith(".skydropx.com");
  if (parsed.username || parsed.password) {
    throw new Error("SKYDROPX_API_URL no puede incluir credenciales embebidas");
  }
  if (!isTestLoopback && parsed.port && parsed.port !== "443") {
    throw new Error("SKYDROPX_API_URL no permite puertos no estándar");
  }
  if (!isAllowed && !isTestLoopback) {
    throw new Error(
      "SKYDROPX_API_URL debe apuntar únicamente a un dominio oficial de Skydropx (*.skydropx.com)",
    );
  }
  if (!isTestLoopback && parsed.protocol !== "https:") {
    throw new Error("SKYDROPX_API_URL requiere HTTPS obligatorio");
  }
  return value;
}

function validateBoldKey(varName: string) {
  return (value: string): string => {
    const trimmed = value.trim();
    if (!trimmed || /\s/.test(trimmed)) {
      throw new Error(
        `${varName} no puede estar vacío ni contener espacios o saltos de línea`,
      );
    }
    return trimmed;
  };
}

function validateNoControlCharsTrimmed(varName: string) {
  return (value: string): string => {
    if (value && /[\r\n]/.test(value)) {
      throw new Error(
        `${varName} no puede contener saltos de línea ni caracteres de control`,
      );
    }
    return value.trim();
  };
}

function validateAlegraApiUrl(value: string): string {
  const parsed = new URL(value);
  const host = parsed.hostname.toLowerCase();
  const isAllowedHost =
    host === "api.alegra.com" || host.endsWith(".alegra.com");
  const isTestLoopback =
    process.env.NODE_ENV === "test" &&
    (host === "localhost" || host === "127.0.0.1");
  if (!isAllowedHost && !isTestLoopback) {
    throw new Error(
      "ALEGRA_API_URL debe apuntar únicamente a un dominio oficial de Alegra (api.alegra.com / *.alegra.com)",
    );
  }
  if (!isTestLoopback && parsed.protocol !== "https:") {
    throw new Error("ALEGRA_API_URL requiere HTTPS obligatorio");
  }
  return value;
}

export const commerceConfigSchemaFields: Joi.SchemaMap = {
  // Bold Payments
  BOLD_IDENTITY_KEY: Joi.string()
    .required()
    .custom(validateBoldKey("BOLD_IDENTITY_KEY")),
  BOLD_SECRET_KEY: Joi.string()
    .required()
    .custom(validateBoldKey("BOLD_SECRET_KEY")),
  BOLD_PUBLIC_KEY: Joi.string()
    .required()
    .custom(validateBoldKey("BOLD_PUBLIC_KEY")),
  BOLD_ENVIRONMENT: Joi.string()
    .valid("sandbox", "production", "test")
    .default("sandbox"),

  // Alegra — Facturación electrónica (Colombia).
  // Optional: if ALEGRA_ENABLED is false or credentials are missing,
  // AlegraService degrades to a no-op and the payment flow continues
  // uninterrupted (OWASP A10 — graceful degradation).
  ALEGRA_ENABLED: Joi.boolean().default(false),
  ALEGRA_EMAIL: Joi.when("ALEGRA_ENABLED", {
    is: true,
    then: Joi.string().email().required(),
    otherwise: Joi.string().email().allow("").default(""),
  }),
  ALEGRA_TOKEN: Joi.when("ALEGRA_ENABLED", {
    is: true,
    then: Joi.string().min(1).required(),
    otherwise: Joi.string().allow("").default(""),
  }),
  ALEGRA_API_URL: Joi.string()
    .uri({ scheme: ["https", "http"] })
    .default("https://api.alegra.com/api/v1")
    .custom(validateAlegraApiUrl),
  ALEGRA_TIMEOUT_MS: Joi.number().integer().min(5000).max(60000).default(30000),
  ALEGRA_BANK_ACCOUNT_ID: Joi.string().allow("").default(""),
  ALEGRA_SELLER_ID: Joi.string().allow("").default(""),
  ALEGRA_ITEM_ID: Joi.string().allow("").default(""),
  ALEGRA_NUMBER_TEMPLATE_ID: Joi.string().allow("").default(""),
  ALEGRA_WEBHOOK_SECRET: Joi.string().allow("").default(""),

  // SURA Movilidad — API de Cotización y Expedición de Seguros de Vehículos (v1.0.0).
  // Fail-closed / graceful degradation (HTTP 503 sin mocks) si SURA_ENABLED=false o faltan llaves.
  SURA_ENABLED: Joi.boolean().default(false),
  SURA_ENV: Joi.string().valid("lab", "production").default("lab"),
  SURA_QUOTE_API_URL: Joi.string()
    .uri({ scheme: ["https", "http"] })
    .default("https://api.labsura.com/apicotizacionmovilidad/v1")
    .custom(validateSuraApiUrl("SURA_QUOTE_API_URL")),
  SURA_ISSUE_API_URL: Joi.string()
    .uri({ scheme: ["https", "http"] })
    .default("https://api.labsura.com/apiexpedicionmovilidad/v1")
    .custom(validateSuraApiUrl("SURA_ISSUE_API_URL")),
  SURA_API_KEY: Joi.string()
    .allow("")
    .default("")
    .custom(validateNoControlCharsTrimmed("SURA_API_KEY")),
  SURA_ISSUE_API_KEY: Joi.string()
    .allow("")
    .default("")
    .custom(validateNoControlCharsTrimmed("SURA_ISSUE_API_KEY")),
  SURA_TIMEOUT_MS: Joi.number().integer().min(5000).max(45000).default(25000),
  SURA_ADVISOR_CODE: Joi.string().allow("").default(""),
  SURA_OFFICE_CODE: Joi.string().allow("").default(""),
  SURA_ADVISOR_DNI: Joi.string().allow("").default(""),
  SURA_ORG_CODE: Joi.string().allow("").default(""),
  SURA_CHANNEL_CODE: Joi.string().allow("").default(""),
  SURA_AGREEMENT_POLICY_NUMBER: Joi.string().allow("").default(""),
  SURA_COLLECTIVE_POLICY_NUMBER: Joi.string().allow("").default(""),

  // Skydropx Pro API v1 — Logística y Envíos (CO). Fail-closed (HTTP 503 sin mocks).
  SKYDROPX_ENABLED: Joi.boolean().default(false),
  SKYDROPX_ENV: Joi.string()
    .valid("sandbox", "production")
    .default("production"),
  SKYDROPX_API_URL: Joi.string()
    .uri({ scheme: ["https", "http"] })
    .default("https://pro.skydropx.com/api/v1")
    .custom(validateSkydropxApiUrl),
  SKYDROPX_CLIENT_ID: Joi.string()
    .allow("")
    .default("")
    .custom(validateNoControlCharsTrimmed("SKYDROPX_CLIENT_ID")),
  SKYDROPX_CLIENT_SECRET: Joi.string()
    .allow("")
    .default("")
    .custom(validateNoControlCharsTrimmed("SKYDROPX_CLIENT_SECRET")),
  SKYDROPX_WEBHOOK_SECRET: Joi.string()
    .allow("")
    .default("")
    .custom(validateNoControlCharsTrimmed("SKYDROPX_WEBHOOK_SECRET")),
  SKYDROPX_TIMEOUT_MS: Joi.number()
    .integer()
    .min(5000)
    .max(45000)
    .default(25000),
};
