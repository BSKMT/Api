import type { Request } from "express";
import { VERIFIED_CLIENT_IP_HEADER } from "../auth/better-auth";
import type { SuraAuditContext } from "./sura-config.service";

export interface AuthenticatedInsuranceRequest extends Request {
  user: {
    userId: string;
    email?: string;
    name?: string;
    role?: string;
    subrol?: string | null;
    authPortal?: string;
  };
}

export function extractSuraAuditContext(req: Request): SuraAuditContext {
  const reqIdHeader = req.headers["x-request-id"];
  const requestId =
    (Array.isArray(reqIdHeader) ? reqIdHeader[0] : reqIdHeader)?.trim() ||
    `sura-${Date.now()}`;
  const verifiedIpHeader = req.headers[VERIFIED_CLIENT_IP_HEADER];
  const clientIp =
    (Array.isArray(verifiedIpHeader)
      ? verifiedIpHeader[0]
      : verifiedIpHeader
    )?.trim() ||
    req.ip ||
    "unknown";
  const rawUa: unknown = req.headers["user-agent"];
  let userAgent: string | null = null;
  if (typeof rawUa === "string") {
    userAgent = rawUa;
  } else if (Array.isArray(rawUa) && typeof rawUa[0] === "string") {
    userAgent = rawUa[0];
  }

  return {
    requestId,
    clientIp,
    userAgent,
    path: req.originalUrl || req.url || "/api/insurance/sura",
    method: req.method || "POST",
  };
}
