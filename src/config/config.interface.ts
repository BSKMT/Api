export interface EnvironmentConfig {
  MONGODB_URI: string;
  BETTER_AUTH_SECRET: string;
  BETTER_AUTH_URL: string;

  CORS_ORIGIN: string;
  PORT: number;
  BOLD_IDENTITY_KEY: string;
  BOLD_SECRET_KEY: string;
  BOLD_PUBLIC_KEY: string;
  BOLD_ENVIRONMENT: string;

  /**
   * Bird — API unificada para email, SMS, WhatsApp y verify.
   * La key (bk_{region}_...) selecciona la region automaticamente.
   */
  BIRD_API_KEY: string;
  BIRD_FROM_EMAIL: string;
  BIRD_FROM_NAME: string;
  BIRD_TEAM_EMAIL: string;
  BIRD_SMS_SENDER: string;

  /** Bird CRM Audiences */
  BIRD_AUDIENCE_USERS_ID?: string;
  BIRD_AUDIENCE_MEMBERS_ID?: string;
  BIRD_AUDIENCE_EMPLOYEES_ID?: string;
  BIRD_AUDIENCE_ADMINS_ID?: string;

  /**
   * Bird WhatsApp — Numero remitente E.164 que el workspace posee y
   * tiene conectado a un WhatsApp Business Account (WABA) en Bird.
   *
   * Requerido para envios free-form (notificaciones del sistema como
   * texto libre). Las plantillas bird_* (Bird-managed) no necesitan
   * este campo.
   *
   * - Si esta vacio o no es E.164 valido, BirdWhatsappService degrada
   *   a no-op y las notificaciones por WhatsApp se omiten sin afectar
   *   los demas canales (OWASP A10:2025 — graceful degradation).
   *
   * Seguridad (OWASP A04:2025): el numero se lee de env, nunca se
   * loguea completo, y se valida formato E.164 antes de cualquier
   * llamada a la API.
   */
  BIRD_WHATSAPP_SENDER: string;

  /**
   * Bird Realtime — WebSocket hosted service for realtime events.
   *
   * - BIRD_REALTIME_APP_ID:  The Realtime app id (`rap_…`) used in
   *   publish/disconnect API paths.
   * - BIRD_REALTIME_KEY:     Public key — safe to ship to the browser
   *   (the Astro frontend reads its own copy via `PUBLIC_BIRD_REALTIME_KEY`).
   * - BIRD_REALTIME_SECRET:  App secret — signs channel authorizations and
   *   member identities server-side. NEVER exposed to the client.
   * - BIRD_REALTIME_REGION:  `us1` or `eu1` — pinned at app creation.
   *
   * Security (OWASP A04:2025 — Cryptographic Failures):
   *   The secret is only read server-side and used for HMAC-SHA256 signing.
   *   It is never logged, never returned in API responses, and never
   *   forwarded to the Astro Worker. If any of the three required values
   *   (APP_ID, KEY, SECRET) is missing, `BirdRealtimeService` degrades to
   *   a no-op and the polling fallback continues to deliver notifications.
   *   (OWASP A10:2025 — Server-Side Request Forgery / degradable design.)
   */
  BIRD_REALTIME_APP_ID: string;
  BIRD_REALTIME_KEY: string;
  BIRD_REALTIME_SECRET: string;
  BIRD_REALTIME_REGION: string;
  /** Bird Webhook signing secret for verifying realtime.* deliveries. */
  BIRD_WEBHOOK_SECRET: string;

  LANDING_PAGE_URL: string;
  PANEL_URL?: string;
  /**
   * A-7: Secret shared between Vercel Cron and the `/api/internal/cron/*`
   * and `/api/membership/internal/cron/*` endpoints. Without it (or if a
   * request is missing the matching `X-Cron-Secret` header or
   * `Authorization: Bearer <secret>`), the cron endpoint 400s.
   */
  CRON_SECRET: string;
  TURNSTILE_SECRET_KEY: string;

  CF_KV_ENABLED: boolean;
  CF_ACCOUNT_ID: string;
  CF_KV_NAMESPACE_ID_PUBLIC: string;
  CF_KV_NAMESPACE_ID_PRIVATE: string;
  CF_KV_API_TOKEN: string;

  /**
   * Verifik — Colombian KYC / identity-verification provider
   * (https://api.verifik.co).
   *
   * - VERIFIK_API_TOKEN: Bearer token issued by the Verifik dashboard.
   *   Server-side only — NEVER exposed to the client or the Astro Worker.
   *   All identity lookups are proxied through this API so the token,
   *   the query patterns and the returned personal data never leave the
   *   server boundary (OWASP A01/A04:2025).
   * - VERIFIK_API_URL: Base URL, overridable for testing. Defaults to
   *   https://api.verifik.co.
   * - VERIFIK_TIMEOUT_MS: Outbound fetch timeout with AbortController
   *   (OWASP A10:2025 — mishandling of exceptional conditions). Defaults
   *   to 15000 ms.
   */
  VERIFIK_API_TOKEN: string;
  VERIFIK_API_URL: string;
  VERIFIK_TIMEOUT_MS: number;

  /**
   * Alegra — Facturación electrónica, pagos, inventario y contactos.
   *
   * - ALEGRA_ENABLED: Feature flag. Si es false, todas las operaciones
   *   degradan a no-ops (OWASP A10 — graceful degradation).
   * - ALEGRA_EMAIL: Correo del usuario de Alegra para Basic Auth.
   *   Server-side only — NUNCA exponer al cliente.
   * - ALEGRA_TOKEN: Token de API de Alegra para Basic Auth.
   *   Se obtiene en app.alegra.com > Configuración > API.
   *   Server-side only — NUNCA exponer al cliente ni loguear.
   * - ALEGRA_API_URL: URL base del API (default: https://api.alegra.com/api/v1).
   * - ALEGRA_TIMEOUT_MS: Timeout para llamadas HTTP (default: 30000).
   * - ALEGRA_BANK_ACCOUNT_ID: ID de cuenta bancaria default para registrar pagos.
   * - ALEGRA_SELLER_ID: ID del vendedor default para asignar en facturas.
   * - ALEGRA_ITEM_ID: ID del item genérico en el catálogo de Alegra (obligatorio
   *   para crear facturas — la API exige un item del catálogo).
   *
   * Seguridad (OWASP A04:2025): email y token son credenciales
   * server-side, leídas de env, nunca logueadas ni devueltas en
   * respuestas. Todas las comunicaciones son sobre HTTPS.
   */
  ALEGRA_ENABLED: boolean;
  ALEGRA_EMAIL: string;
  ALEGRA_TOKEN: string;
  ALEGRA_API_URL: string;
  ALEGRA_TIMEOUT_MS: number;
  ALEGRA_BANK_ACCOUNT_ID: string;
  ALEGRA_SELLER_ID: string;
  ALEGRA_ITEM_ID: string;
  ALEGRA_NUMBER_TEMPLATE_ID?: string;
  ALEGRA_WEBHOOK_SECRET?: string;

  /**
   * Mapbox — Mapas satelitales, geocodificación inversa y cálculo de rutas ARPHA.
   */
  MAPBOX_ACCESS_TOKEN?: string;

  /**
   * Comma-separated list of authorized secret tokens for allied workshop service orders.
   */
  ALLIED_WORKSHOP_TOKENS?: string;

  /** Node environment runtime */
  NODE_ENV?: "development" | "production" | "test";

  /** Google OAuth (legacy env) & Passkey config */
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  PASSKEY_RP_ID?: string;
  PASSKEY_EXTRA_ORIGINS?: string;
  ASSETLINKS_EXTRA_SHA256?: string;

  /** Bird WhatsApp template override */
  BIRD_WHATSAPP_TEMPLATE_SLUG?: string;

  /** NestJS Observe APM */
  OBSERVE_APP_KEY?: string;
  OBSERVE_APP_SECRET?: string;

  /** Cloudinary Media Platform */
  CLOUDINARY_CLOUD_NAME?: string;
  CLOUDINARY_API_KEY?: string;
  CLOUDINARY_API_SECRET?: string;
  CLOUDINARY_URL?: string;
  CLOUDINARY_UPLOAD_PRESET?: string;
  CLOUDINARY_TIMEOUT_MS?: number;

  /** Cryptographic & Cookie Governance (NIST CSF 2.0 GV.SC-07, PR.DS-01) */
  FIELD_ENCRYPTION_KEY?: string;
  PROFILE_TOKEN_SECRET?: string;
  CSRF_SECRET?: string;
  COOKIE_SAME_SITE?: string;
  SECDEVOPS_ALERT_PHONE?: string;
  SECURITY_ALERT_PHONE?: string;

  /**
   * VULN-17: Shared secret injected by Cloudflare Transform Rules (`X-CF-Origin-Secret`)
   * to prevent direct access to the Vercel serverless origin bypassing Cloudflare WAF.
   */
  CF_ORIGIN_SECRET?: string;

  /**
   * Shared secret for Cloudflare Edge Gateway (`bskmt-edge-gateway`) internal batch ingestion & webhook delivery.
   */
  INTERNAL_EDGE_SECRET?: string;

  /**
   * VULN-08: Comma-separated list of E.164 country prefixes allowed for SMS dispatches (default: "+57").
   */
  ALLOWED_SMS_PREFIXES?: string;

  /**
   * SURA Movilidad — API de Cotización y Expedición de Seguros de Vehículos (v1.0.0).
   * Credenciales server-side únicamente (x-apikey). Si faltan o SURA_ENABLED=false,
   * los endpoints degradan limpiamente con HTTP 503 sin datos sintéticos.
   */
  SURA_ENABLED?: boolean;
  SURA_ENV?: "lab" | "production";
  SURA_QUOTE_API_URL?: string;
  SURA_ISSUE_API_URL?: string;
  SURA_API_KEY?: string;
  SURA_ISSUE_API_KEY?: string;
  SURA_TIMEOUT_MS?: number;
  SURA_ADVISOR_CODE?: string;
  SURA_OFFICE_CODE?: string;
  SURA_ADVISOR_DNI?: string;
  SURA_ORG_CODE?: string;
  SURA_CHANNEL_CODE?: string;
  SURA_AGREEMENT_POLICY_NUMBER?: string;
  SURA_COLLECTIVE_POLICY_NUMBER?: string;

  /**
   * Skydropx Pro API v1 — Logística centralizada, cotización multi-transportadora,
   * emisión de guías, recolecciones y rastreo en tiempo real (Colombia CO).
   * Credenciales OAuth 2.0 server-side únicamente. Si faltan o SKYDROPX_ENABLED=false,
   * los endpoints degradan limpiamente con HTTP 503 sin mocks ni datos sintéticos.
   */
  SKYDROPX_ENABLED?: boolean;
  SKYDROPX_ENV?: "sandbox" | "production";
  SKYDROPX_API_URL?: string;
  SKYDROPX_CLIENT_ID?: string;
  SKYDROPX_CLIENT_SECRET?: string;
  SKYDROPX_WEBHOOK_SECRET?: string;
  SKYDROPX_TIMEOUT_MS?: number;
}
