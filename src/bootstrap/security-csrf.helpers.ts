import type { Request } from "express";
import { validateDoubleSubmitCsrf } from "../common/csrf/csrf.helper";
import { extractCsrfCookieTokens } from "../common/csrf/csrf-cookie.helper";
import { hasSessionTokenCookie } from "../auth/better-auth-cookie.helper";
import { normalizeSecurityPath } from "./security-origin.helpers";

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

export function isCsrfExemptPath(path = ""): boolean {
  const normalized = normalizeSecurityPath(path);
  if (!normalized) return false;
  return (
    CSRF_EXEMPT_PATHS.has(normalized) ||
    normalized.startsWith("/api/internal/cron/") ||
    INTERNAL_EDGE_WORKFLOW_PATH_PATTERN.test(normalized)
  );
}

export function isOriginAllowed(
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

export function isNativeAppClient(req: Request): boolean {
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

export function validateCsrfHeaderIfPresent(
  req: Request,
  secret: string,
): boolean {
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
