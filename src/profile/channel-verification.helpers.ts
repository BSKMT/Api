import {
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  Logger,
} from "@nestjs/common";
import { getMongoDb } from "../auth/better-auth";
import { maskPhone, sanitizeForLog } from "../common/utils/log-redact.util";
import { ObjectId } from "mongodb";
import type { KvCacheService } from "../kv/kv-cache.service";

export class ChannelThrottleStore {
  private readonly store = new Map<string, number[]>();

  constructor(
    private readonly windowMs = 5 * 60 * 1000,
    private readonly maxSends = 3,
    private readonly kvCache?: KvCacheService,
    private readonly namespace = "channel",
  ) {}

  private kvKey(key: string): string {
    return `throttle:${this.namespace}:${key}`;
  }

  async enforce(key: string, logger?: Logger): Promise<void> {
    const now = Date.now();
    const cutoff = now - this.windowMs;
    let timestamps: number[] = [];

    if (this.kvCache?.isAvailable()) {
      try {
        const cached = await this.kvCache.get<number[]>(this.kvKey(key), true);
        if (Array.isArray(cached)) {
          timestamps = cached.filter(
            (t) => typeof t === "number" && t > cutoff,
          );
        }
      } catch {
        timestamps = (this.store.get(key) ?? []).filter((t) => t > cutoff);
      }
    } else {
      timestamps = (this.store.get(key) ?? []).filter((t) => t > cutoff);
    }

    if (timestamps.length >= this.maxSends) {
      logger?.warn(
        `Throttle: ${maskPhone(key)} exceeded ${this.maxSends} sends in ${this.windowMs / 1000}s`,
      );
      throw new HttpException(
        "Has solicitado demasiados codigos. Espera 5 minutos e intenta de nuevo.",
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }

  async record(key: string): Promise<void> {
    const now = Date.now();
    const cutoff = now - this.windowMs;
    let timestamps = (this.store.get(key) ?? []).filter((t) => t > cutoff);

    if (this.kvCache?.isAvailable()) {
      try {
        const cached = await this.kvCache.get<number[]>(this.kvKey(key), true);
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
    this.store.set(key, timestamps);

    if (this.kvCache?.isAvailable()) {
      try {
        const ttlSec = Math.ceil(this.windowMs / 1000);
        await this.kvCache.set(this.kvKey(key), timestamps, ttlSec, true);
      } catch {
        // Fallback local silencioso
      }
    }
  }
}

export async function handleVerifyCheckResult(
  result: {
    success: boolean;
    reason?: string | null;
    attemptsRemaining?: number | null;
  },
  onExhausted: () => Promise<void> | void,
): Promise<void> {
  if (!result.success) {
    if (result.reason === "expired" || result.reason === "attempts_exhausted") {
      await onExhausted();
      throw new HttpException(
        "El codigo ha expirado o se agotaron los intentos. Solicita uno nuevo.",
        HttpStatus.GONE,
      );
    }
    const remaining =
      typeof result.attemptsRemaining === "number" &&
      result.attemptsRemaining >= 0
        ? ` Intentos restantes: ${result.attemptsRemaining}`
        : "";
    throw new BadRequestException(`Código incorrecto.${remaining}`);
  }
}

export async function updateBetterAuthEmail(
  betterAuthId: string,
  normalizedEmail: string,
  logger: Logger,
): Promise<void> {
  if (!betterAuthId?.trim()) {
    throw new BadRequestException(
      "No se pudo actualizar el correo: cuenta sin identificador de autenticación.",
    );
  }
  try {
    const db = getMongoDb();
    const idFilters: Record<string, unknown>[] = [{ id: betterAuthId }];
    if (ObjectId.isValid(betterAuthId)) {
      idFilters.push({ _id: new ObjectId(betterAuthId) });
    }
    const existingBaConflict = await db.collection("user").findOne({
      email: normalizedEmail,
      $nor: idFilters,
    });
    if (existingBaConflict) {
      throw new ConflictException(
        "No se pudo completar el cambio de correo. Intenta con otro correo.",
      );
    }
    const res = await db.collection("user").updateOne(
      { $or: idFilters },
      {
        $set: {
          email: normalizedEmail,
          emailVerified: true,
          updatedAt: new Date(),
        },
      },
    );
    if (!res || res.matchedCount < 1) {
      logger.error(
        `verifyEmailChange: Better Auth user not found for betterAuthId=${sanitizeForLog(betterAuthId)}`,
      );
      throw new BadRequestException(
        "No se pudo sincronizar el cambio de correo con el servicio de autenticación.",
      );
    }
  } catch (err: unknown) {
    if (
      err instanceof BadRequestException ||
      err instanceof ConflictException
    ) {
      throw err;
    }
    logger.error(
      `verifyEmailChange: Failed to update Better Auth user: ${sanitizeForLog(
        err instanceof Error ? err.message : String(err),
      )}`,
    );
    throw new BadRequestException(
      "No se pudo actualizar el correo. Intenta de nuevo.",
    );
  }
}

export async function sendEmailChangeSecurityAlert(
  emailService: {
    sendNotificationEmail: (data: {
      to: string;
      title: string;
      message: string;
    }) => Promise<boolean>;
  },
  user: {
    email: string;
    profile?: {
      "datos-personales"?: {
        primerNombre?: string;
      };
    };
  },
  normalizedEmail: string,
  logger: Logger,
): Promise<void> {
  try {
    const nombre = user.profile?.["datos-personales"]?.primerNombre || "Piloto";
    await emailService.sendNotificationEmail({
      to: user.email,
      title: "Seguridad BSKMT: Solicitud de cambio de correo electrónico",
      message: `Hola ${nombre}. Te informamos que se ha solicitado cambiar tu correo electrónico en BSKMT a ${normalizedEmail}. Si no realizaste esta solicitud, cambia tu contraseña inmediatamente o contacta a soporte técnico.`,
    });
  } catch (notifyErr) {
    logger.warn(
      `Alerta de cambio de correo al email previo falló: ${notifyErr instanceof Error ? notifyErr.message : String(notifyErr)}`,
    );
  }
}
