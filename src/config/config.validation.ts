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

export const configValidationSchema = Joi.object({
  MONGODB_URI: Joi.string().uri().required(),
  BETTER_AUTH_SECRET: Joi.string().min(32).required(),
  BETTER_AUTH_URL: Joi.string().uri().default("http://localhost:3000"),

  CORS_ORIGIN: Joi.string().required(),
  PORT: Joi.number().default(3000),
  BOLD_IDENTITY_KEY: Joi.string()
    .required()
    .custom((value: string) => {
      const trimmed = value.trim();
      if (!trimmed || /\s/.test(trimmed)) {
        throw new Error(
          "BOLD_IDENTITY_KEY no puede estar vacío ni contener espacios o saltos de línea",
        );
      }
      return trimmed;
    }),
  BOLD_SECRET_KEY: Joi.string()
    .required()
    .custom((value: string) => {
      const trimmed = value.trim();
      if (!trimmed || /\s/.test(trimmed)) {
        throw new Error(
          "BOLD_SECRET_KEY no puede estar vacío ni contener espacios o saltos de línea",
        );
      }
      return trimmed;
    }),
  BOLD_PUBLIC_KEY: Joi.string()
    .required()
    .custom((value: string) => {
      const trimmed = value.trim();
      if (!trimmed || /\s/.test(trimmed)) {
        throw new Error(
          "BOLD_PUBLIC_KEY no puede estar vacío ni contener espacios o saltos de línea",
        );
      }
      return trimmed;
    }),
  BOLD_ENVIRONMENT: Joi.string()
    .valid("sandbox", "production", "test")
    .default("sandbox"),

  // Bird — email, SMS, WhatsApp y verify
  BIRD_API_KEY: Joi.string()
    .allow("")
    .default("")
    .custom((value: string) => {
      const trimmed = value.trim();
      if (
        trimmed &&
        (!/^b[km]_(us1|eu1)_\S+$/.test(trimmed) || /\s/.test(trimmed))
      ) {
        throw new Error(
          "BIRD_API_KEY debe tener formato bk_us1_..., bk_eu1_..., bm_us1_... o bm_eu1_... sin espacios ni saltos de línea",
        );
      }
      return trimmed;
    }),
  BIRD_FROM_EMAIL: Joi.string()
    .email()
    .allow("")
    .default("no_responder@bskmt.com"),
  BIRD_FROM_NAME: Joi.string().allow("").default("BSK Motorcycle Team"),
  BIRD_TEAM_EMAIL: Joi.string().email().allow("").default("contacto@bskmt.com"),
  BIRD_SMS_SENDER: Joi.string().allow("").default("BSKMT"),

  // Bird CRM Audiences
  BIRD_AUDIENCE_USERS_ID: Joi.string()
    .allow("")
    .default("adn_01m10ftkpeeyz9hmdk1ahy3s1h"),
  BIRD_AUDIENCE_MEMBERS_ID: Joi.string()
    .allow("")
    .default("adn_01m10fv8axe26v3v646cmwj63s"),
  BIRD_AUDIENCE_EMPLOYEES_ID: Joi.string()
    .allow("")
    .default("adn_01m5g854wbe05snnxfb17zct16"),
  BIRD_AUDIENCE_ADMINS_ID: Joi.string()
    .allow("")
    .default("adn_01m10fw0chfqfseb3c4260yghq"),

  // Bird WhatsApp — numero remitente E.164 que el workspace posee y
  // tiene conectado a un WhatsApp Business Account (WABA) en Bird.
  // Requerido para envios free-form (fuera de plantillas bird_*).
  // Si no esta configurado o es invalido, WhatsApp degrada a no-op
  // (OWASP A10 — graceful degradation).
  BIRD_WHATSAPP_SENDER: Joi.string()
    .allow("")
    .default("")
    .custom((value: string) => {
      if (value && !/^\+[1-9]\d{5,14}$/.test(value)) {
        throw new Error(
          "BIRD_WHATSAPP_SENDER debe ser un numero E.164 valido " +
            "(ej: +13124495648). Obten el numero desde Bird dashboard > " +
            "WhatsApp > Numbers.",
        );
      }
      return value;
    }),

  // Bird Realtime — WebSocket hosted service.
  // All four are optional: if any required trio (APP_ID, KEY, SECRET) is
  // missing, BirdRealtimeService degrades to a no-op and the polling
  // fallback continues to work (OWASP A10 — graceful degradation).
  BIRD_REALTIME_APP_ID: Joi.string()
    .allow("")
    .default("")
    .custom((value: string) => {
      if (value && !/^rap_\S+$/.test(value)) {
        throw new Error(
          "BIRD_REALTIME_APP_ID debe tener formato rap_... (Bird Realtime dashboard)",
        );
      }
      return value;
    }),
  BIRD_REALTIME_KEY: Joi.string().allow("").default(""),
  BIRD_REALTIME_SECRET: Joi.string().allow("").default(""),
  BIRD_REALTIME_REGION: Joi.string()
    .empty("")
    .default("us1")
    .valid("us1", "eu1"),
  BIRD_WEBHOOK_SECRET: Joi.string().allow("").default(""),

  LANDING_PAGE_URL: Joi.string().uri().default("http://localhost:4321"),
  PANEL_URL: Joi.string().uri().default("http://localhost:3000"),
  CRON_SECRET: Joi.string().min(16).required(),
  TURNSTILE_SECRET_KEY: Joi.string().allow("").default(""),
  MAPBOX_ACCESS_TOKEN: Joi.string()
    .allow("")
    .default("")
    .custom((value: string) => {
      if (value && !/^(pk|sk)\.\S+$/.test(value.trim())) {
        throw new Error(
          "MAPBOX_ACCESS_TOKEN debe iniciar con pk. o sk. sin espacios ni caracteres de control",
        );
      }
      return value;
    }),

  CF_KV_ENABLED: Joi.boolean().default(false),
  CF_ACCOUNT_ID: Joi.when("CF_KV_ENABLED", {
    is: true,
    then: Joi.string()
      .pattern(/^[a-f0-9]{32}$/i)
      .required(),
    otherwise: Joi.string().allow("").default(""),
  }),
  CF_KV_NAMESPACE_ID_PUBLIC: Joi.when("CF_KV_ENABLED", {
    is: true,
    then: Joi.string()
      .pattern(/^[a-f0-9]{32}$/i)
      .required(),
    otherwise: Joi.string().allow("").default(""),
  }),
  CF_KV_NAMESPACE_ID_PRIVATE: Joi.when("CF_KV_ENABLED", {
    is: true,
    then: Joi.string()
      .pattern(/^[a-f0-9]{32}$/i)
      .required(),
    otherwise: Joi.string().allow("").default(""),
  }),
  CF_KV_API_TOKEN: Joi.when("CF_KV_ENABLED", {
    is: true,
    then: Joi.string().min(32).required(),
    otherwise: Joi.string().allow("").default(""),
  }),

  // Verifik — KYC / identity verification (Colombia: CC, CE, PPT, PEP) y RUNT/SIMIT/Fasecolda.
  // Optional on purpose: if the token is missing the identity-verification
  // endpoints degrade to a 503 "no disponible" instead of crashing boot,
  // mirroring the Bird degrade-to-no-op pattern (OWASP A10:2025).
  VERIFIK_API_TOKEN: Joi.string()
    .allow("")
    .default("")
    .custom((value: string) => {
      if (value && /[\r\n]/.test(value)) {
        throw new Error(
          "VERIFIK_API_TOKEN no puede contener saltos de línea ni caracteres de control",
        );
      }
      return value;
    }),
  VERIFIK_API_URL: Joi.string()
    .uri({ scheme: ["https", "http"] })
    .default("https://api.verifik.co")
    .custom((value: string) => {
      const parsed = new URL(value);
      const host = parsed.hostname.toLowerCase();
      const isAllowedHost =
        host === "api.verifik.co" ||
        host === "verifik.app" ||
        host.endsWith(".verifik.co");
      const isTestLoopback =
        process.env.NODE_ENV === "test" &&
        (host === "localhost" || host === "127.0.0.1");
      if (!isAllowedHost && !isTestLoopback) {
        throw new Error(
          "VERIFIK_API_URL debe apuntar únicamente a un dominio oficial de Verifik (api.verifik.co / *.verifik.co / verifik.app)",
        );
      }
      if (!isTestLoopback && parsed.protocol !== "https:") {
        throw new Error("VERIFIK_API_URL requiere HTTPS obligatorio");
      }
      return value;
    }),
  VERIFIK_TIMEOUT_MS: Joi.number()
    .integer()
    .min(2000)
    .max(60000)
    .default(15000),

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
    .custom((value: string) => {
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
    }),
  ALEGRA_TIMEOUT_MS: Joi.number().integer().min(5000).max(60000).default(30000),
  ALEGRA_BANK_ACCOUNT_ID: Joi.string().allow("").default(""),
  ALEGRA_SELLER_ID: Joi.string().allow("").default(""),
  ALEGRA_ITEM_ID: Joi.string().allow("").default(""),
  ALEGRA_NUMBER_TEMPLATE_ID: Joi.string().allow("").default(""),
  ALEGRA_WEBHOOK_SECRET: Joi.string().allow("").default(""),
  ALLIED_WORKSHOP_TOKENS: Joi.string().allow("").default(""),

  // Cloudinary — Media Platform (Images, Videos, Transformations & Storage)
  CLOUDINARY_CLOUD_NAME: Joi.string().allow("").default(""),
  CLOUDINARY_API_KEY: Joi.string().allow("").default(""),
  CLOUDINARY_API_SECRET: Joi.string().allow("").default(""),
  CLOUDINARY_URL: Joi.string().allow("").default(""),
  CLOUDINARY_UPLOAD_PRESET: Joi.string().allow("").default(""),
  CLOUDINARY_TIMEOUT_MS: Joi.number()
    .integer()
    .min(1000)
    .max(120000)
    .default(30000),

  FIELD_ENCRYPTION_KEY: Joi.string().min(32).allow("").default(""),
  PROFILE_TOKEN_SECRET: Joi.string().min(32).allow("").default(""),
  CSRF_SECRET: Joi.string().min(32).allow("").default(""),
  COOKIE_SAME_SITE: Joi.string().valid("lax", "strict", "none").default("lax"),
  SECDEVOPS_ALERT_PHONE: Joi.string().allow("").default(""),
  SECURITY_ALERT_PHONE: Joi.string().allow("").default(""),

  NODE_ENV: Joi.string()
    .valid("development", "production", "test")
    .default("development"),

  GOOGLE_CLIENT_ID: Joi.string().allow("").default(""),
  GOOGLE_CLIENT_SECRET: Joi.string().allow("").default(""),
  PASSKEY_RP_ID: Joi.string().allow("").default(""),
  PASSKEY_EXTRA_ORIGINS: Joi.string().allow("").default(""),
  ASSETLINKS_EXTRA_SHA256: Joi.string().allow("").default(""),

  BIRD_WHATSAPP_TEMPLATE_SLUG: Joi.string().allow("").default(""),

  OBSERVE_APP_KEY: Joi.string().allow("").default(""),
  OBSERVE_APP_SECRET: Joi.string().allow("").default(""),

  CF_ORIGIN_SECRET: Joi.string().min(32).allow("").default(""),
  INTERNAL_EDGE_SECRET: Joi.string().min(32).allow("").default(""),
  ALLOWED_SMS_PREFIXES: Joi.string().allow("").default("+57"),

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
    .custom((value: string) => {
      if (value && /[\r\n]/.test(value)) {
        throw new Error(
          "SURA_API_KEY no puede contener saltos de línea ni caracteres de control",
        );
      }
      return value.trim();
    }),
  SURA_ISSUE_API_KEY: Joi.string()
    .allow("")
    .default("")
    .custom((value: string) => {
      if (value && /[\r\n]/.test(value)) {
        throw new Error(
          "SURA_ISSUE_API_KEY no puede contener saltos de línea ni caracteres de control",
        );
      }
      return value.trim();
    }),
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
    .custom((value: string) => {
      if (value && /[\r\n]/.test(value)) {
        throw new Error(
          "SKYDROPX_CLIENT_ID no puede contener saltos de línea ni caracteres de control",
        );
      }
      return value.trim();
    }),
  SKYDROPX_CLIENT_SECRET: Joi.string()
    .allow("")
    .default("")
    .custom((value: string) => {
      if (value && /[\r\n]/.test(value)) {
        throw new Error(
          "SKYDROPX_CLIENT_SECRET no puede contener saltos de línea ni caracteres de control",
        );
      }
      return value.trim();
    }),
  SKYDROPX_WEBHOOK_SECRET: Joi.string()
    .allow("")
    .default("")
    .custom((value: string) => {
      if (value && /[\r\n]/.test(value)) {
        throw new Error(
          "SKYDROPX_WEBHOOK_SECRET no puede contener saltos de línea ni caracteres de control",
        );
      }
      return value.trim();
    }),
  SKYDROPX_TIMEOUT_MS: Joi.number()
    .integer()
    .min(5000)
    .max(45000)
    .default(25000),
});

export function validateConfig(
  config: Record<string, unknown>,
): Record<string, unknown> {
  const result = configValidationSchema.validate(config, {
    abortEarly: true,
    allowUnknown: true,
  });
  if (result.error) {
    throw new Error(`Config validation error: ${result.error.message}`);
  }
  return result.value as Record<string, unknown>;
}
