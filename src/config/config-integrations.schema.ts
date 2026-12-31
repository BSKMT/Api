import Joi from "joi";

function validateVerifikApiUrl(value: string): string {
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
}

export const integrationsConfigSchemaFields: Joi.SchemaMap = {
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
  BIRD_WHATSAPP_TEMPLATE_SLUG: Joi.string().allow("").default(""),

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
    .custom(validateVerifikApiUrl),
  VERIFIK_TIMEOUT_MS: Joi.number()
    .integer()
    .min(2000)
    .max(60000)
    .default(15000),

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
};
