import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Logger,
  ServiceUnavailableException,
} from "@nestjs/common";
import {
  VerifikService,
  type VerifikDocumentType,
  type VerifikLookupResult,
} from "../verifik/verifik.service";
import { maskDocument } from "../common/utils/log-redact.util";
import {
  DOCUMENT_NUMBER_PATTERN,
  REQUIRES_EXPEDITION_DATE,
  mapDocumentType,
} from "./identity-verification-matcher";
import {
  getColombiaTodayIso,
  toIsoDate,
  toVerifikDate,
} from "./identity-verification-checks";
import type { KvCacheService } from "../kv/kv-cache.service";
import type { VerifyIdentityDto } from "./dto/verify-identity.dto";

const IN_FLIGHT_LOCK_TTL_SECONDS = 60;
const IN_FLIGHT_LOCK_MAX_AGE_MS = 30_000;

interface InFlightLockRecord {
  lockedAt: number;
}

export class IdentityAttemptThrottle {
  private readonly logger = new Logger(IdentityAttemptThrottle.name);
  private readonly windowMs = 10 * 60 * 1000;
  private readonly maxAttempts = 3;
  private readonly attempts = new Map<string, number[]>();
  private readonly inFlight = new Set<string>();

  constructor(private readonly kvCache?: KvCacheService) {}

  private isKvLockActive(
    existing: InFlightLockRecord | boolean | null,
  ): boolean {
    if (existing === true) return true;
    if (
      existing &&
      typeof existing === "object" &&
      typeof existing.lockedAt === "number"
    ) {
      return Date.now() - existing.lockedAt < IN_FLIGHT_LOCK_MAX_AGE_MS;
    }
    return false;
  }

  async acquireInFlight(userId: string): Promise<void> {
    if (this.inFlight.has(userId)) {
      throw new HttpException(
        "Ya hay una verificación de identidad en curso. Espera unos segundos.",
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    if (this.kvCache?.isAvailable()) {
      const existing = await this.kvCache
        .get<InFlightLockRecord | boolean>(`lock:id:${userId}`, true)
        .catch(() => null);
      if (this.isKvLockActive(existing)) {
        throw new HttpException(
          "Ya hay una verificación de identidad en curso. Espera unos segundos.",
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
      await this.kvCache
        .set(
          `lock:id:${userId}`,
          { lockedAt: Date.now() },
          IN_FLIGHT_LOCK_TTL_SECONDS,
          true,
        )
        .catch(() => {});
    }
    this.inFlight.add(userId);
  }

  async releaseInFlight(userId: string): Promise<void> {
    this.inFlight.delete(userId);
    if (this.kvCache?.isAvailable()) {
      await this.kvCache.delete(`lock:id:${userId}`, true).catch(() => {});
    }
  }

  async enforce(userId: string): Promise<void> {
    const now = Date.now();
    const cutoff = now - this.windowMs;
    let timestamps: number[] = [];

    if (this.kvCache?.isAvailable()) {
      try {
        const cached = await this.kvCache.get<number[]>(
          `throttle:id:${userId}`,
          true,
        );
        if (Array.isArray(cached)) {
          timestamps = cached.filter(
            (t) => typeof t === "number" && t > cutoff,
          );
        }
      } catch {
        timestamps = (this.attempts.get(userId) ?? []).filter(
          (t) => t > cutoff,
        );
      }
    } else {
      timestamps = (this.attempts.get(userId) ?? []).filter((t) => t > cutoff);
    }

    if (timestamps.length >= this.maxAttempts) {
      this.logger.warn(
        `Identity-verification throttle: user ${userId} exceeded ${this.maxAttempts} attempts in 10 min`,
      );
      throw new HttpException(
        "Has superado el limite de intentos de verificacion. Espera 10 minutos e intenta de nuevo.",
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }

  async record(userId: string): Promise<void> {
    const now = Date.now();
    const cutoff = now - this.windowMs;
    let timestamps = (this.attempts.get(userId) ?? []).filter(
      (t) => t > cutoff,
    );

    if (this.kvCache?.isAvailable()) {
      try {
        const cached = await this.kvCache.get<number[]>(
          `throttle:id:${userId}`,
          true,
        );
        if (Array.isArray(cached)) {
          const merged = new Set<number>([
            ...timestamps,
            ...cached.filter((t) => typeof t === "number" && t > cutoff),
          ]);
          timestamps = Array.from(merged).sort((a, b) => a - b);
        }
      } catch {
        // Fallback local si falla la lectura previa de KV
      }
    }

    timestamps.push(now);
    this.attempts.set(userId, timestamps);

    if (this.kvCache?.isAvailable()) {
      try {
        const ttlSec = Math.ceil(this.windowMs / 1000);
        await this.kvCache.set(
          `throttle:id:${userId}`,
          timestamps,
          ttlSec,
          true,
        );
      } catch {
        // Fallback local silencioso
      }
    }
  }
}

const NUMERIC_IDENTITY_DOC_TYPES = new Set<VerifikDocumentType>([
  "CC",
  "CE",
  "PPT",
  "PEP",
  "NIT",
  "TI",
  "RC",
]);

function validateForeignerExpeditionDate(
  verifikType: VerifikDocumentType,
  rawDate?: string,
): string | null {
  if (!REQUIRES_EXPEDITION_DATE[verifikType]) {
    return null;
  }
  const verifikExpeditionDate = toVerifikDate(rawDate);
  if (!verifikExpeditionDate) {
    throw new BadRequestException(
      "Debes ingresar la fecha de expedición de tu documento de extranjería (AAAA-MM-DD).",
    );
  }
  if (verifikType === "PPT") {
    const isoExp = toIsoDate(verifikExpeditionDate);
    if (!isoExp || isoExp < "2021-03-01" || isoExp >= getColombiaTodayIso()) {
      throw new BadRequestException(
        "La fecha de expedición del PPT debe ser igual o posterior al 01/03/2021 y anterior a hoy.",
      );
    }
  }
  return verifikExpeditionDate;
}

export function extractAndValidateDocument(
  personal: Record<string, unknown>,
  dto?:
    | {
        documentType?: string;
        documentNumber?: string;
        expeditionDate?: string;
      }
    | string,
): {
  verifikType: VerifikDocumentType;
  documentNumber: string;
  verifikExpeditionDate: string | null;
} {
  const dtoObj =
    typeof dto === "string" ? { expeditionDate: dto } : (dto ?? {});
  const rawType = (
    dtoObj.documentType?.trim() ||
    (typeof personal.tipoDocumento === "string" ? personal.tipoDocumento : "")
  ).trim();
  const rawNumber = (
    dtoObj.documentNumber?.trim() ||
    (typeof personal.numeroDocumento === "string"
      ? personal.numeroDocumento
      : "")
  ).trim();

  const verifikType = mapDocumentType(rawType);
  if (!verifikType) {
    throw new BadRequestException(
      "El tipo de documento seleccionado no admite verificación automática (CC, CE, PPT o PEP). Contacta al equipo BSK.",
    );
  }

  const documentNumber = NUMERIC_IDENTITY_DOC_TYPES.has(verifikType)
    ? rawNumber.replace(/\D/g, "")
    : rawNumber.toUpperCase().replace(/[^A-Z0-9-]/g, "");
  if (!DOCUMENT_NUMBER_PATTERN[verifikType].test(documentNumber)) {
    throw new BadRequestException(
      verifikType === "PEP"
        ? "El número de PEP debe tener exactamente 15 dígitos."
        : "El número de documento no tiene un formato válido. Corrígelo e intenta de nuevo.",
    );
  }

  const verifikExpeditionDate = validateForeignerExpeditionDate(
    verifikType,
    dtoObj.expeditionDate,
  );

  return { verifikType, documentNumber, verifikExpeditionDate };
}

export function handleLookupFailure(
  lookup: Extract<VerifikLookupResult, { ok: false }>,
  userId: string,
  documentNumber: string,
  logger: Logger,
): never {
  if (lookup.reason === "not_found" || lookup.reason === "invalid_input") {
    throw new BadRequestException(lookup.message);
  }
  logger.warn(
    `Verifik lookup failed (${lookup.reason}) for user ${userId} doc ${maskDocument(documentNumber)}`,
  );
  throw new ServiceUnavailableException(lookup.message);
}

const AUTO_VERIFIABLE_DOC_TYPES = new Set<VerifikDocumentType>([
  "CC",
  "CE",
  "PPT",
  "PEP",
]);

export function isAutoVerifiableDocumentType(
  verifikType: VerifikDocumentType,
): boolean {
  return AUTO_VERIFIABLE_DOC_TYPES.has(verifikType);
}

export function mergeDeclaredPersonalForKyc(
  storedPersonal: Record<string, unknown>,
  dto?: VerifyIdentityDto | string,
): Record<string, unknown> {
  if (!dto || typeof dto === "string") {
    return { ...storedPersonal };
  }
  const merged: Record<string, unknown> = { ...storedPersonal };
  const textFields = [
    "primerNombre",
    "segundoNombre",
    "primerApellido",
    "segundoApellido",
    "genero",
  ] as const;

  for (const field of textFields) {
    const raw = dto[field];
    if (typeof raw === "string" && raw.trim().length > 0) {
      merged[field] = raw.trim();
    }
  }

  if (typeof dto.fechaNacimiento === "string" && dto.fechaNacimiento.trim()) {
    const trimmedDob = dto.fechaNacimiento.trim();
    if (toVerifikDate(trimmedDob)) {
      merged.fechaNacimiento = trimmedDob;
    }
  }

  return merged;
}

export async function callVerifikService(
  verifikService: VerifikService,
  verifikType: VerifikDocumentType,
  documentNumber: string,
  expeditionDate: string | null,
): Promise<Awaited<ReturnType<VerifikService["verifyCedula"]>>> {
  switch (verifikType) {
    case "CC":
      return verifikService.verifyCedula(documentNumber);
    case "CE":
      return verifikService.verifyCe(documentNumber, expeditionDate ?? "");
    case "PPT":
      return verifikService.verifyPpt(documentNumber, expeditionDate ?? "");
    case "PEP":
      return verifikService.verifyPep(documentNumber, expeditionDate ?? "");
    default:
      return {
        ok: false,
        reason: "invalid_input",
        message: `El tipo de documento '${verifikType}' no es admitido para verificación automática de identidad.`,
      };
  }
}
