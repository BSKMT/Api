import { createHash, timingSafeEqual } from "node:crypto";
import type { NestExpressApplication } from "@nestjs/platform-express";
import type { ConfigService } from "@nestjs/config";
import type { Request, Response, NextFunction } from "express";
import type { EnvironmentConfig } from "../config/config.interface";
import { validateDoubleSubmitCsrf } from "../common/csrf/csrf.helper";
import {
  extractCsrfCookieTokens,
  resolveCsrfSecret,
} from "../common/csrf/csrf-cookie.helper";
import { hasSessionTokenCookie } from "../auth/better-auth-cookie.helper";
import { VERIFIED_CLIENT_IP_HEADER } from "../auth/better-auth";

function isConstantTimeMatch(provided: string, expected: string): boolean {
  const hashA = createHash("sha256").update(provided, "utf8").digest();
  const hashB = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(hashA, hashB);
}

const CSRF_EXEMPT_PATHS = new Set([
  "/api/payments/webhook",
  "/api/payments/webhook/batch",
  "/api/internal/batch-ingest",
  "/api/membership/webhook",
  "/api/alegra/webhook",
  "/api/alegra/webhook/batch",
  "/api/membership/internal/cron/sweep-pending",
  "/api/events/internal/cron/sweep-stale-registrations",
  "/api/shop/internal/cron/expire-pending",
  "/api/payments/internal/cron/reconcile-invoicing",
  "/api/garage/internal/cron/document-alerts",
  "/api/internal/webhooks/bird/realtime",
  "/api/garage/allied/service-order",
  "/api/notifications/renewal-reminder",
  "/api/internal/insurance/sura/cron/sweep-pending",
  "/api/logistics/skydropx/webhook",
  "/api/logistics/skydropx/webhook/batch",
]);

const INTERNAL_EDGE_WORKFLOW_PATH_PATTERN =
  /^\/api\/internal\/(?:membership\/[a-z0-9_-]{1,64}\/(?:activate|sweep-expiration)|insurance\/sura\/[0-9a-f]{24}\/poll-status)$/;

function normalizeSecurityPath(rawPath = ""): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return null;
  }
  if (
    decoded.includes("\\") ||
    decoded.split("/").some((seg) => seg === "." || seg === "..")
  ) {
    return null;
  }
  let normalized = decoded
    .replace(/\/{2,}/g, "/")
    .toLowerCase()
    .trim();
  while (normalized.length > 1 && normalized.endsWith("/")) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

export function isCsrfExemptPath(path = ""): boolean {
  const normalized = normalizeSecurityPath(path);
  if (!normalized) return false;
  return (
    CSRF_EXEMPT_PATHS.has(normalized) ||
    normalized.startsWith("/api/internal/cron/") ||
    INTERNAL_EDGE_WORKFLOW_PATH_PATTERN.test(normalized)
  );
}

function isOriginAllowed(
  req: Request,
  allowedOrigins: Set<string>,
): boolean | null {
  if (req.headers.origin) return allowedOrigins.has(req.headers.origin);
  if (req.headers.referer) {
    try {
      return allowedOrigins.has(new URL(req.headers.referer).origin);
    } catch {
      return false;
    }
  }
  return null;
}

const NATIVE_UA_SUBSTRINGS = ["BSK", "Expo", "okhttp", "CFNetwork"];

function isNativeAppClient(req: Request): boolean {
  const cookieHeader = req.headers.cookie ?? "";
  if (
    req.headers["sec-fetch-site"] ||
    req.headers["sec-fetch-mode"] ||
    hasSessionTokenCookie(cookieHeader) ||
    cookieHeader.includes("bskmt.csrf")
  ) {
    return false;
  }
  const platform = req.headers["x-device-platform"];
  if (platform !== "android" && platform !== "ios") return false;
  const userAgent = (req.headers["user-agent"] as string) ?? "";
  return NATIVE_UA_SUBSTRINGS.some((s) => userAgent.includes(s));
}

function validateCsrfHeaderIfPresent(req: Request, secret: string): boolean {
  const csrfHeader = Array.isArray(req.headers["x-csrf-token"])
    ? req.headers["x-csrf-token"][0]
    : req.headers["x-csrf-token"];

  const cookieHeader = req.headers.cookie ?? "";
  const { tokens: csrfCookies, hasCookieEntry } =
    extractCsrfCookieTokens(cookieHeader);

  if (csrfHeader) {
    return csrfCookies.some((csrfCookie) =>
      validateDoubleSubmitCsrf(csrfHeader, csrfCookie, secret),
    );
  }

  // If a CSRF cookie is present in browser request, the matching x-csrf-token header is strictly mandatory
  if (hasCookieEntry) {
    return false;
  }

  // If the request carries session cookies without a CSRF cookie, only exempt
  // trusted server-to-server BFF proxy requests (`x-cf-origin-secret`), never
  // general Cloudflare-proxied browser traffic (`x-bskmt-origin-secret`).
  const isSessionCookie = hasSessionTokenCookie(cookieHeader);
  if (isSessionCookie) {
    const isBffVerified =
      (req as Request & { bffOriginVerified?: boolean }).bffOriginVerified ===
      true;
    if (!isBffVerified) {
      return false;
    }
  }

  return true;
}

const VERCEL_INTERNAL_PATHS = new Set([
  "/health",
  "/api/health",
  "/api/membership/internal/cron/sweep-pending",
  "/api/events/internal/cron/sweep-stale-registrations",
  "/api/shop/internal/cron/expire-pending",
  "/api/payments/internal/cron/reconcile-invoicing",
  "/api/garage/internal/cron/document-alerts",
  "/api/internal/insurance/sura/cron/sweep-pending",
]);

function isVercelInternalCronOrHealthPath(rawPath = ""): boolean {
  const normalizedPath = normalizeSecurityPath(rawPath);
  if (!normalizedPath) return false;
  return (
    VERCEL_INTERNAL_PATHS.has(normalizedPath) ||
    normalizedPath.startsWith("/api/internal/cron/")
  );
}

export function isBffOriginVerified(
  req: Pick<Request, "headers">,
  cfOriginSecret: string,
  isProduction: boolean,
): boolean {
  if (!cfOriginSecret) {
    return !isProduction;
  }
  const cfHeader = req.headers["x-cf-origin-secret"];
  const provided = Array.isArray(cfHeader) ? cfHeader[0] : cfHeader;
  return (
    typeof provided === "string" &&
    provided.length > 0 &&
    isConstantTimeMatch(provided, cfOriginSecret)
  );
}

export function evaluateOriginAccess(
  req: Pick<Request, "headers" | "path">,
  cfOriginSecret: string,
  isProduction: boolean,
): { allowed: boolean; verified: boolean } {
  if (!cfOriginSecret) {
    return { allowed: true, verified: !isProduction };
  }
  // Cloudflare Request Header Transform Rules forbid headers starting with `x-cf-*` / `cf-*`.
  // Support `x-bskmt-origin-secret` (Cloudflare Transform Rules) AND `x-cf-origin-secret` (Workers BFF).
  const bskmtHeader = req.headers["x-bskmt-origin-secret"];
  const cfHeader = req.headers["x-cf-origin-secret"];
  const candidates = [
    Array.isArray(bskmtHeader) ? bskmtHeader[0] : bskmtHeader,
    Array.isArray(cfHeader) ? cfHeader[0] : cfHeader,
  ];
  const isSecretValid = candidates.some(
    (provided) =>
      typeof provided === "string" &&
      provided.length > 0 &&
      isConstantTimeMatch(provided, cfOriginSecret),
  );
  if (isSecretValid) {
    return { allowed: true, verified: true };
  }
  if (isVercelInternalCronOrHealthPath(req.path)) {
    return { allowed: true, verified: !isProduction };
  }
  return { allowed: false, verified: false };
}

export function applyVerifiedCloudflareIp(
  req: Request,
  verified: boolean,
): string {
  // Nunca confiar en un valor enviado por el cliente para nuestra cabecera interna
  delete req.headers[VERIFIED_CLIENT_IP_HEADER];

  if (!verified) {
    delete req.headers["cf-connecting-ip"];
    const fallbackIp = req.ip || req.socket?.remoteAddress || "unknown";
    req.headers[VERIFIED_CLIENT_IP_HEADER] = fallbackIp;
    return fallbackIp;
  }

  const cfConnectingIp = req.headers["cf-connecting-ip"];
  const realClientIp = Array.isArray(cfConnectingIp)
    ? cfConnectingIp[0]
    : cfConnectingIp;
  if (typeof realClientIp === "string" && realClientIp.trim().length > 0) {
    const cleanIp = realClientIp.trim();
    req.headers["x-forwarded-for"] = cleanIp;
    req.headers[VERIFIED_CLIENT_IP_HEADER] = cleanIp;
    return cleanIp;
  }

  const fallbackIp = req.ip || req.socket?.remoteAddress || "unknown";
  req.headers[VERIFIED_CLIENT_IP_HEADER] = fallbackIp;
  return fallbackIp;
}

export function setupSecurityMiddleware(
  app: NestExpressApplication,
  configService: ConfigService<EnvironmentConfig>,
  panelUrl: string,
  landingPageUrl: string,
) {
  const isProduction =
    configService.get<string>("NODE_ENV", { infer: true }) === "production";
  const cfOriginSecret =
    configService.get<string>("CF_ORIGIN_SECRET", { infer: true })?.trim() ??
    "";

  // F-12: Trust 2 hops (Cloudflare + Vercel) only when CF origin auth is configured;
  // otherwise trust 1 hop (Vercel Edge only) so clients cannot spoof X-Forwarded-For.
  app.set("trust proxy", cfOriginSecret ? 2 : 1);

  app.use((req: Request, res: Response, next: NextFunction) => {
    const originCheck = evaluateOriginAccess(req, cfOriginSecret, isProduction);
    if (!originCheck.allowed) {
      return res
        .status(403)
        .json({ message: "Direct origin access is not allowed" });
    }

    (
      req as Request & {
        cfOriginVerified?: boolean;
        bffOriginVerified?: boolean;
      }
    ).cfOriginVerified = originCheck.verified;
    (
      req as Request & {
        cfOriginVerified?: boolean;
        bffOriginVerified?: boolean;
      }
    ).bffOriginVerified = isBffOriginVerified(
      req,
      cfOriginSecret,
      isProduction,
    );
    applyVerifiedCloudflareIp(req, originCheck.verified);

    res.setHeader(
      "Permissions-Policy",
      "camera=(), microphone=(), geolocation=(), payment=()",
    );
    res.setHeader(
      "Cache-Control",
      "no-store, no-cache, must-revalidate, proxy-revalidate",
    );
    res.setHeader("Pragma", "no-cache");
    res.setHeader("Expires", "0");
    res.setHeader("X-Robots-Tag", "noindex, nofollow, noarchive");
    next();
  });

  app.useSecurityHeaders({
    crossOriginOpenerPolicy: { policy: "same-origin" },
    crossOriginEmbedderPolicy: { policy: "unsafe-none" },
    crossOriginResourcePolicy: { policy: "same-origin" },
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", "data:", "https:"],
        fontSrc: ["'self'", "data:"],
        connectSrc: ["'self'"],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'"],
        frameAncestors: ["'none'"],
      },
    },
  });

  const rawCorsOrigin =
    configService.get<string>("CORS_ORIGIN", { infer: true }) ??
    "https://bskmt.com";
  const configuredOrigins = rawCorsOrigin
    .split(",")
    .map((o) => o.trim())
    .filter(Boolean);

  const localDevScheme = "http";
  const devOrigins = isProduction
    ? []
    : [
        `${localDevScheme}://localhost:3000`,
        `${localDevScheme}://localhost:4321`,
        `${localDevScheme}://localhost:4322`,
        `${localDevScheme}://localhost:5173`,
        "https://10.0.2.2",
      ];
  const rawAllowedOrigins = [
    ...configuredOrigins,
    "https://bskmt.com",
    "https://www.bskmt.com",
    "https://dash.bskmt.com",
    "https://console.bskmt.com",
    "https://panel.bskmt.com",
    "https://super.bskmt.com",
    landingPageUrl,
    panelUrl,
    ...devOrigins,
  ];
  const allowedOriginsList = Array.from(
    new Set(
      rawAllowedOrigins.filter((originUrl) => {
        if (!isProduction) return Boolean(originUrl);
        try {
          const parsed = new URL(originUrl);
          return (
            parsed.protocol === "https:" &&
            parsed.hostname !== "localhost" &&
            parsed.hostname !== "127.0.0.1"
          );
        } catch {
          return false;
        }
      }),
    ),
  );

  app.enableCors({
    origin: (origin, callback) => {
      callback(null, !origin || allowedOriginsList.includes(origin));
    },
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"],
    credentials: true,
    allowedHeaders: [
      "Content-Type",
      "Authorization",
      "X-CSRF-Token",
      "X-Device-Platform",
      "X-App-Version",
      "X-Request-Id",
      "Accept",
    ],
    maxAge: 86400,
  });

  const allowedOrigins = new Set(allowedOriginsList);
  const csrfSecret = resolveCsrfSecret(
    configService.get<string>("CSRF_SECRET", { infer: true }),
    configService.get<string>("BETTER_AUTH_SECRET", { infer: true }),
  );

  app.use((req: Request, res: Response, next: NextFunction) => {
    if (!["POST", "PUT", "PATCH", "DELETE"].includes(req.method)) return next();
    if (isCsrfExemptPath(req.path)) return next();
    if (!validateCsrfHeaderIfPresent(req, csrfSecret)) {
      return res.status(403).json({ message: "Invalid CSRF token" });
    }
    const originResult = isOriginAllowed(req, allowedOrigins);
    if (originResult === true) return next();
    if (originResult === false) {
      return res.status(403).json({ message: "Origin or Referer not allowed" });
    }
    if (isNativeAppClient(req)) return next();
    return res
      .status(403)
      .json({ message: "Origin or Referer header required" });
  });
}
