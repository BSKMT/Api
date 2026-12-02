import {
  CanActivate,
  ExecutionContext,
  Injectable,
  Logger,
  UnauthorizedException,
} from "@nestjs/common";
import { createHash, timingSafeEqual } from "node:crypto";
import type { Request } from "express";

export interface AlliedWorkshopRequest extends Request {
  alliedWorkshopName?: string;
}

interface ParsedWorkshopEntry {
  tokenHash: Buffer;
  workshopName: string;
}

function sha256Digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

function parseConfiguredWorkshopEntries(): ParsedWorkshopEntry[] {
  const rawEntries = (process.env.ALLIED_WORKSHOP_TOKENS ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);

  const validEntries: ParsedWorkshopEntry[] = [];
  for (const entry of rawEntries) {
    const colonIdx = entry.indexOf(":");
    if (colonIdx <= 0) {
      // AUD-H05: Reject entries missing explicit ":WorkshopName" mapping
      continue;
    }
    const token = entry.slice(0, colonIdx).trim();
    const workshopName = entry.slice(colonIdx + 1).trim();
    if (!token || !workshopName) {
      continue;
    }
    validEntries.push({
      tokenHash: sha256Digest(token),
      workshopName,
    });
  }
  return validEntries;
}

/**
 * AUD-H05: Constant-time SHA-256 verification across all configured entries
 * without short-circuiting. Returns the server-configured workshop name or null.
 */
export function resolveAlliedWorkshopFromToken(provided: string): {
  configured: boolean;
  workshopName: string | null;
} {
  const entries = parseConfiguredWorkshopEntries();
  if (entries.length === 0) {
    return { configured: false, workshopName: null };
  }

  const providedHash = sha256Digest(provided);
  let matchedWorkshopName: string | null = null;

  for (const entry of entries) {
    const isMatch = timingSafeEqual(providedHash, entry.tokenHash);
    if (isMatch) {
      matchedWorkshopName = entry.workshopName;
    }
  }

  return { configured: true, workshopName: matchedWorkshopName };
}

/**
 * Auth-before-validation guard for `POST /api/garage/allied/service-order`.
 * Rejects unauthenticated requests with 401 BEFORE NestJS ValidationPipe runs,
 * preventing DTO schema enumeration and unauthenticated payload parsing.
 */
@Injectable()
export class AlliedWorkshopGuard implements CanActivate {
  private readonly logger = new Logger(AlliedWorkshopGuard.name);

  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<AlliedWorkshopRequest>();
    const headerRaw = req.headers["x-workshop-token"];
    const headerToken = Array.isArray(headerRaw) ? headerRaw[0] : headerRaw;
    const bodyToken =
      req.body &&
      typeof req.body === "object" &&
      typeof (req.body as { workshopAuthToken?: unknown }).workshopAuthToken ===
        "string"
        ? (req.body as { workshopAuthToken: string }).workshopAuthToken
        : "";
    const provided = (headerToken ?? bodyToken).trim();

    if (!provided) {
      const { configured } = resolveAlliedWorkshopFromToken("");
      if (!configured) {
        this.logger.warn(
          "ALLIED_WORKSHOP_TOKENS no está configurado — rechazando solicitud de taller aliado.",
        );
        throw new UnauthorizedException(
          "Servicio de talleres aliados no configurado o deshabilitado.",
        );
      }
      throw new UnauthorizedException(
        "Token de autorización de taller aliado requerido",
      );
    }

    const { configured, workshopName } =
      resolveAlliedWorkshopFromToken(provided);

    if (!configured) {
      this.logger.warn(
        "ALLIED_WORKSHOP_TOKENS no está configurado — rechazando solicitud de taller aliado.",
      );
      throw new UnauthorizedException(
        "Servicio de talleres aliados no configurado o deshabilitado.",
      );
    }

    if (!workshopName) {
      throw new UnauthorizedException(
        "Token de autorización de taller aliado inválido",
      );
    }

    req.alliedWorkshopName = workshopName;
    return true;
  }
}
