import type { NestExpressApplication } from "@nestjs/platform-express";
import type { ConfigService } from "@nestjs/config";
import type { Request, Response, NextFunction } from "express";
import type { EnvironmentConfig } from "../config/config.interface";
import { resolveCsrfSecret } from "../common/csrf/csrf-cookie.helper";
import {
  applySecurityResponseHeaders,
  applyVerifiedCloudflareIp,
  evaluateOriginAccess,
  isBffOriginVerified,
  resolveAllowedCorsOrigins,
} from "./security-origin.helpers";
import {
  isCsrfExemptPath,
  isNativeAppClient,
  isOriginAllowed,
  validateCsrfHeaderIfPresent,
} from "./security-csrf.helpers";

export {
  isBffOriginVerified,
  evaluateOriginAccess,
  applyVerifiedCloudflareIp,
} from "./security-origin.helpers";
export { isCsrfExemptPath } from "./security-csrf.helpers";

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

    const enrichedReq = req as Request & {
      cfOriginVerified?: boolean;
      bffOriginVerified?: boolean;
    };
    enrichedReq.cfOriginVerified = originCheck.verified;
    enrichedReq.bffOriginVerified = isBffOriginVerified(
      req,
      cfOriginSecret,
      isProduction,
    );
    applyVerifiedCloudflareIp(req, originCheck.verified);
    applySecurityResponseHeaders(res);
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
  const allowedOriginsList = resolveAllowedCorsOrigins(
    rawCorsOrigin,
    panelUrl,
    landingPageUrl,
    isProduction,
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
