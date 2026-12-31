import type { ConfigService } from "@nestjs/config";
import type { EnvironmentConfig } from "../config/config.interface";
import { sanitizeForLog } from "../common/utils/log-redact.util";
import {
  ALEGRA_ALLOWED_API_HOSTS,
  ALEGRA_DEFAULT_API_URL,
  ALEGRA_DEFAULT_TIMEOUT_MS,
  ALEGRA_MAX_TIMEOUT_MS,
  ALEGRA_MIN_TIMEOUT_MS,
} from "./alegra.constants";

export function isAlegraConfigured(
  configService: ConfigService<EnvironmentConfig>,
): boolean {
  const rawEnabled: unknown = configService.get("ALEGRA_ENABLED", {
    infer: true,
  });
  const enabled = rawEnabled === true || rawEnabled === "true";
  if (!enabled) return false;
  const email = configService
    .get<string>("ALEGRA_EMAIL", { infer: true })
    ?.trim();
  const token = configService
    .get<string>("ALEGRA_TOKEN", { infer: true })
    ?.trim();
  return Boolean(email && token);
}

export function getAlegraAuthHeader(
  configService: ConfigService<EnvironmentConfig>,
): string {
  const email =
    configService.get<string>("ALEGRA_EMAIL", { infer: true })?.trim() ?? "";
  const token =
    configService.get<string>("ALEGRA_TOKEN", { infer: true })?.trim() ?? "";
  const credentials = Buffer.from(`${email}:${token}`, "utf8").toString(
    "base64",
  );
  return `Basic ${credentials}`;
}

export function getAlegraTimeoutMs(
  configService: ConfigService<EnvironmentConfig>,
): number {
  const raw: unknown = configService.get("ALEGRA_TIMEOUT_MS", { infer: true });
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return ALEGRA_DEFAULT_TIMEOUT_MS;
  return Math.min(
    ALEGRA_MAX_TIMEOUT_MS,
    Math.max(ALEGRA_MIN_TIMEOUT_MS, Math.trunc(parsed)),
  );
}

function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === "/") {
    end -= 1;
  }
  return end === value.length ? value : value.slice(0, end);
}

export function getAlegraBaseUrl(
  configService: ConfigService<EnvironmentConfig>,
): string {
  const raw = stripTrailingSlashes(
    (
      configService.get<string>("ALEGRA_API_URL", { infer: true }) ??
      ALEGRA_DEFAULT_API_URL
    ).trim(),
  );

  const isProd =
    configService.get<string>("NODE_ENV", { infer: true }) === "production";

  try {
    const parsed = new URL(raw);
    if (parsed.username || parsed.password) {
      return ALEGRA_DEFAULT_API_URL;
    }
    const host = parsed.hostname.toLowerCase();
    if (isProd) {
      if (parsed.protocol !== "https:" || !ALEGRA_ALLOWED_API_HOSTS.has(host)) {
        return ALEGRA_DEFAULT_API_URL;
      }
      return stripTrailingSlashes(`${parsed.origin}${parsed.pathname}`);
    }
    const isAllowedDev =
      parsed.protocol === "https:" ||
      (parsed.protocol === "http:" &&
        (host === "localhost" || host === "127.0.0.1"));
    return isAllowedDev
      ? stripTrailingSlashes(`${parsed.origin}${parsed.pathname}`)
      : ALEGRA_DEFAULT_API_URL;
  } catch {
    return ALEGRA_DEFAULT_API_URL;
  }
}

export function getSafePathForLog(path: string): string {
  return sanitizeForLog(path.split("?")[0] || "/");
}

export function buildAlegraRequestHeaders(
  configService: ConfigService<EnvironmentConfig>,
  body: unknown,
  extraHeaders?: Record<string, string>,
): Record<string, string> {
  const headers: Record<string, string> = {
    Authorization: getAlegraAuthHeader(configService),
    Accept: "application/json",
  };
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
  }
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      if (v && k.toLowerCase() !== "authorization") {
        headers[k] = v;
      }
    }
  }
  return headers;
}
