import type { GarageMotorcycle } from "./schemas/garage-motorcycle.schema";

const DAY_MS = 24 * 60 * 60 * 1000;

export const VERIFIK_SIMIT_COOLDOWN_DAYS = 15;
export const VERIFIK_FULL_DIAGNOSTIC_COOLDOWN_DAYS = 30;
export const VERIFIK_RENEWAL_BYPASS_WINDOW_DAYS = 15;

export interface VerifikCooldownDecision {
  allowed: boolean;
  servedFromCache: boolean;
  bypassedForRenewal: boolean;
  lastSyncedAt: string | null;
  nextAllowedAt: string | null;
  remainingDays: number;
  message: string;
}

function daysUntilDate(
  date: Date | string | null | undefined,
  nowMs: number,
): number | null {
  if (!date) return null;
  const ms = new Date(date).getTime();
  if (Number.isNaN(ms)) return null;
  return Math.ceil((ms - nowMs) / DAY_MS);
}

function isDocumentDueForRenewal(
  moto: Pick<GarageMotorcycle, "soatExpiryDate" | "rtmExpiryDate">,
  nowMs: number,
): boolean {
  const soatDays = daysUntilDate(moto.soatExpiryDate, nowMs);
  const rtmDays = daysUntilDate(moto.rtmExpiryDate, nowMs);
  const soatDue =
    soatDays !== null && soatDays <= VERIFIK_RENEWAL_BYPASS_WINDOW_DAYS;
  const rtmDue =
    rtmDays !== null && rtmDays <= VERIFIK_RENEWAL_BYPASS_WINDOW_DAYS;
  return soatDue || rtmDue;
}

/**
 * Evaluates whether a paid full Verifik diagnostic sync (`POST /garage/motorcycles/:id/sync`)
 * should hit Verifik APIs or return the MongoDB cached snapshot at $0 cost.
 *
 * Rules:
 * - First sync (never synced) -> allowed.
 * - SOAT or RTM expired or expiring within 15 days -> allowed (renewal bypass, 24h anti-spam floor).
 * - Otherwise -> 30-day cooldown protects Verifik credit budget.
 */
export function evaluateFullVerifikCooldown(
  moto: Pick<
    GarageMotorcycle,
    "fullDiagnosticLastSyncedAt" | "soatExpiryDate" | "rtmExpiryDate"
  >,
  nowMs = Date.now(),
): VerifikCooldownDecision {
  const lastSync = moto.fullDiagnosticLastSyncedAt
    ? new Date(moto.fullDiagnosticLastSyncedAt)
    : null;
  if (!lastSync || Number.isNaN(lastSync.getTime())) {
    return {
      allowed: true,
      servedFromCache: false,
      bypassedForRenewal: false,
      lastSyncedAt: null,
      nextAllowedAt: null,
      remainingDays: 0,
      message: "Primera sincronización oficial autorizada.",
    };
  }

  const elapsedMs = Math.max(0, nowMs - lastSync.getTime());
  const renewalBypass = isDocumentDueForRenewal(moto, nowMs);

  // Even during renewal bypass, enforce a 24h anti-double-click floor.
  const effectiveCooldownDays = renewalBypass
    ? 1
    : VERIFIK_FULL_DIAGNOSTIC_COOLDOWN_DAYS;
  const cooldownMs = effectiveCooldownDays * DAY_MS;

  if (elapsedMs >= cooldownMs) {
    return {
      allowed: true,
      servedFromCache: false,
      bypassedForRenewal: renewalBypass,
      lastSyncedAt: lastSync.toISOString(),
      nextAllowedAt: null,
      remainingDays: 0,
      message: renewalBypass
        ? "Actualización habilitada por proximidad de vencimiento de SOAT/RTM."
        : "Actualización oficial habilitada.",
    };
  }

  const remainingMs = cooldownMs - elapsedMs;
  const remainingDays = Math.max(1, Math.ceil(remainingMs / DAY_MS));
  const nextAllowedAt = new Date(lastSync.getTime() + cooldownMs).toISOString();
  const daysAgo = Math.floor(elapsedMs / DAY_MS);
  const agoLabel = daysAgo === 0 ? "hoy" : `hace ${daysAgo} día(s)`;

  return {
    allowed: false,
    servedFromCache: true,
    bypassedForRenewal: false,
    lastSyncedAt: lastSync.toISOString(),
    nextAllowedAt,
    remainingDays,
    message: `Mostrando ficha oficial verificada ${agoLabel}. Próxima consulta completa disponible en ${remainingDays} día(s) (o antes si tu SOAT/RTM está próximo a vencer).`,
  };
}

/**
 * Evaluates whether a dedicated SIMIT plate check (`POST /garage/motorcycles/:id/simit-check`)
 * should call Verifik (`/v2/co/simit/consultar/placa`) or return the MongoDB cached fines snapshot.
 */
export function evaluateSimitCooldown(
  moto: Pick<GarageMotorcycle, "finesLastCheckedAt" | "finesStatus">,
  nowMs = Date.now(),
): VerifikCooldownDecision {
  const lastCheck = moto.finesLastCheckedAt
    ? new Date(moto.finesLastCheckedAt)
    : null;
  if (
    !lastCheck ||
    Number.isNaN(lastCheck.getTime()) ||
    moto.finesStatus === "DESCONOCIDO"
  ) {
    return {
      allowed: true,
      servedFromCache: false,
      bypassedForRenewal: false,
      lastSyncedAt:
        lastCheck && !Number.isNaN(lastCheck.getTime())
          ? lastCheck.toISOString()
          : null,
      nextAllowedAt: null,
      remainingDays: 0,
      message: "Consulta SIMIT habilitada.",
    };
  }

  const elapsedMs = Math.max(0, nowMs - lastCheck.getTime());
  const cooldownMs = VERIFIK_SIMIT_COOLDOWN_DAYS * DAY_MS;

  if (elapsedMs >= cooldownMs) {
    return {
      allowed: true,
      servedFromCache: false,
      bypassedForRenewal: false,
      lastSyncedAt: lastCheck.toISOString(),
      nextAllowedAt: null,
      remainingDays: 0,
      message: "Consulta SIMIT habilitada.",
    };
  }

  const remainingDays = Math.max(
    1,
    Math.ceil((cooldownMs - elapsedMs) / DAY_MS),
  );
  const nextAllowedAt = new Date(
    lastCheck.getTime() + cooldownMs,
  ).toISOString();
  const daysAgo = Math.floor(elapsedMs / DAY_MS);
  const agoLabel = daysAgo === 0 ? "hoy" : `hace ${daysAgo} día(s)`;

  return {
    allowed: false,
    servedFromCache: true,
    bypassedForRenewal: false,
    lastSyncedAt: lastCheck.toISOString(),
    nextAllowedAt,
    remainingDays,
    message: `Mostrando resultado SIMIT verificado ${agoLabel}. Próxima consulta disponible en ${remainingDays} día(s).`,
  };
}
