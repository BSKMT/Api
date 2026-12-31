import { createHash, timingSafeEqual } from "node:crypto";
import type { Request, Response } from "express";
import { VERIFIED_CLIENT_IP_HEADER } from "../auth/better-auth";

export function isConstantTimeMatch(
  provided: string,
  expected: string,
): boolean {
  const hashA = createHash("sha256").update(provided, "utf8").digest();
  const hashB = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(hashA, hashB);
}

export function normalizeSecurityPath(rawPath = ""): string | null {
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

export function applySecurityResponseHeaders(res: Response): void {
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
}

export function resolveAllowedCorsOrigins(
  rawCorsOrigin: string,
  panelUrl: string,
  landingPageUrl: string,
  isProduction: boolean,
): string[] {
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

  return Array.from(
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
}
