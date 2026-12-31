import Joi from "joi";

export const coreConfigSchemaFields: Joi.SchemaMap = {
  MONGODB_URI: Joi.string().uri().required(),
  BETTER_AUTH_SECRET: Joi.string().min(32).required(),
  BETTER_AUTH_URL: Joi.string().uri().default("http://localhost:3000"),

  CORS_ORIGIN: Joi.string().required(),
  PORT: Joi.number().default(3000),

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

  ALLIED_WORKSHOP_TOKENS: Joi.string().allow("").default(""),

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

  OBSERVE_APP_KEY: Joi.string().allow("").default(""),
  OBSERVE_APP_SECRET: Joi.string().allow("").default(""),

  CF_ORIGIN_SECRET: Joi.string().min(32).allow("").default(""),
  INTERNAL_EDGE_SECRET: Joi.string().min(32).allow("").default(""),
  ALLOWED_SMS_PREFIXES: Joi.string().allow("").default("+57"),
};
