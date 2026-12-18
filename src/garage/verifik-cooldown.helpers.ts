import type { GarageMotorcycle } from "./schemas/garage-motorcycle.schema";
import type {
  VerifikFinesRecord,
  VerifikFullDiagnosticRecord,
  VerifikSinisterRecord,
  VerifikTaxesRecord,
} from "../verifik/verifik.interfaces";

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

type CooldownDateInput = Date | string | null | undefined;
type CooldownDateValue = Date | string | null;

function parseValidDate(value: CooldownDateInput): Date | null {
  if (!value) return null;
  const parsed = value instanceof Date ? value : new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/**
 * Returns the most recent valid timestamp between the persisted motorcycle field
 * and any external per-(user, plate) KV cooldown record, defeating plate-swap resets.
 */
export function pickLatestCooldownDate(
  primary: CooldownDateInput,
  secondary?: CooldownDateValue,
): Date | null {
  const a = parseValidDate(primary);
  const b = parseValidDate(secondary);
  if (a && b) return a.getTime() >= b.getTime() ? a : b;
  return a ?? b;
}

function daysUntilDate(date: CooldownDateInput, nowMs: number): number | null {
  const parsed = parseValidDate(date);
  if (!parsed) return null;
  return Math.ceil((parsed.getTime() - nowMs) / DAY_MS);
}

/**
 * Renewal bypass is ONLY honored for RUNT-verified dates (`isRuntVerified === true`).
 * Manual PATCH edits clear `isRuntVerified`, preventing users from forging near-expiry
 * dates to bypass the 30-day Verifik credit cooldown.
 */
function isDocumentDueForRenewal(
  moto: Pick<GarageMotorcycle, "soatExpiryDate" | "rtmExpiryDate"> & {
    isRuntVerified?: boolean;
  },
  nowMs: number,
): boolean {
  if (moto.isRuntVerified !== true) {
    return false;
  }
  const soatDays = daysUntilDate(moto.soatExpiryDate, nowMs);
  const rtmDays = daysUntilDate(moto.rtmExpiryDate, nowMs);
  const soatDue =
    soatDays !== null && soatDays <= VERIFIK_RENEWAL_BYPASS_WINDOW_DAYS;
  const rtmDue =
    rtmDays !== null && rtmDays <= VERIFIK_RENEWAL_BYPASS_WINDOW_DAYS;
  return soatDue || rtmDue;
}

/**
 * Evaluates whether a paid full Verifik diagnostic sync (`POST /garage/motorcycles/:id/sync`
 * or `GET /garage/motorcycles/:id/diagnostic`) should hit Verifik APIs or return the
 * MongoDB cached snapshot at $0 cost.
 *
 * Rules:
 * - First sync (never synced, including per-plate KV check) -> allowed.
 * - RUNT-verified SOAT or RTM expired or expiring within 15 days -> allowed (renewal bypass, 24h anti-spam floor).
 * - Otherwise -> 30-day cooldown protects Verifik credit budget.
 */
export function evaluateFullVerifikCooldown(
  moto: Pick<
    GarageMotorcycle,
    "fullDiagnosticLastSyncedAt" | "soatExpiryDate" | "rtmExpiryDate"
  > & { isRuntVerified?: boolean },
  nowMs = Date.now(),
  externalLastSyncedAt?: CooldownDateValue,
): VerifikCooldownDecision {
  const lastSync = pickLatestCooldownDate(
    moto.fullDiagnosticLastSyncedAt,
    externalLastSyncedAt,
  );
  if (!lastSync) {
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
  externalLastCheckedAt?: CooldownDateValue,
): VerifikCooldownDecision {
  const externalDate = parseValidDate(externalLastCheckedAt);
  const lastCheck = pickLatestCooldownDate(
    moto.finesLastCheckedAt,
    externalDate,
  );
  const hasKnownStatus =
    moto.finesStatus !== "DESCONOCIDO" || Boolean(externalDate);
  if (!lastCheck || !hasKnownStatus) {
    return {
      allowed: true,
      servedFromCache: false,
      bypassedForRenewal: false,
      lastSyncedAt: lastCheck ? lastCheck.toISOString() : null,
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

/**
 * Builds a $0-cost `VerifikFullDiagnosticRecord` directly from MongoDB persisted
 * motorcycle fields when `GET /garage/motorcycles/:id/diagnostic` hits the 30-day
 * Verifik cooldown (prevents bypassing the cooldown via the diagnostic endpoint).
 */
export function buildCachedFullDiagnosticFromMoto(
  moto: Pick<
    GarageMotorcycle,
    | "plate"
    | "brand"
    | "modelLine"
    | "year"
    | "displacementCc"
    | "color"
    | "vinOrEngineNumber"
    | "isRuntVerified"
    | "soatExpiryDate"
    | "insuranceCompany"
    | "policyNumber"
    | "runtSoatStatus"
    | "rtmExpiryDate"
    | "runtCdaName"
    | "runtRtmStatus"
    | "finesCount"
    | "finesTotalAmount"
    | "finesStatus"
    | "finesLastCheckedAt"
    | "finesDetails"
    | "taxesStatus"
    | "taxesPendingYears"
    | "fasecoldaCode"
    | "fasecoldaValue"
    | "sibgaValuation"
    | "valuationDetails"
    | "sinisterCount"
    | "sinisterStatus"
    | "sinisterDetails"
    | "picoYPlacaCity"
    | "fullDiagnosticLastSyncedAt"
  >,
  cooldown: VerifikCooldownDecision,
): VerifikFullDiagnosticRecord {
  const syncedAt =
    cooldown.lastSyncedAt ??
    (moto.fullDiagnosticLastSyncedAt
      ? new Date(moto.fullDiagnosticLastSyncedAt).toISOString()
      : new Date().toISOString());
  const finesStatus = (moto.finesStatus ??
    "DESCONOCIDO") as VerifikFinesRecord["status"];
  const taxesStatus = (moto.taxesStatus ??
    "DESCONOCIDO") as VerifikTaxesRecord["status"];
  const sinisterStatus = (moto.sinisterStatus ??
    "DESCONOCIDO") as VerifikSinisterRecord["status"];

  return {
    vehicle: {
      plate: moto.plate,
      brand: moto.brand,
      modelLine: moto.modelLine,
      year: moto.year,
      displacementCc: moto.displacementCc,
      color: moto.color,
      serviceType: null,
      classType: null,
      engineNumber: null,
      vinOrChassis: moto.vinOrEngineNumber ?? null,
      soat: moto.soatExpiryDate
        ? {
            expiryDate: new Date(moto.soatExpiryDate).toISOString(),
            startDate: null,
            insuranceCompany: moto.insuranceCompany ?? null,
            policyNumber: moto.policyNumber ?? null,
            status: moto.runtSoatStatus ?? null,
          }
        : null,
      rtm: moto.rtmExpiryDate
        ? {
            expiryDate: new Date(moto.rtmExpiryDate).toISOString(),
            certificateNumber: null,
            expeditionDate: null,
            cdaName: moto.runtCdaName ?? null,
            status: moto.runtRtmStatus ?? null,
          }
        : null,
      verifikId: null,
    },
    fines: {
      hasFines: (moto.finesCount ?? 0) > 0,
      totalFines: moto.finesCount ?? 0,
      totalAmount: moto.finesTotalAmount ?? 0,
      fines: (moto.finesDetails ??
        []) as unknown as VerifikFinesRecord["fines"],
      lastCheckedAt: moto.finesLastCheckedAt
        ? new Date(moto.finesLastCheckedAt).toISOString()
        : syncedAt,
      status: finesStatus,
    },
    taxes: {
      plate: moto.plate,
      pendingYears: moto.taxesPendingYears ?? [],
      totalAmount: 0,
      status: taxesStatus,
    },
    valuation: {
      plate: moto.plate,
      fasecoldaCode: moto.fasecoldaCode ?? null,
      fasecoldaValue: moto.fasecoldaValue ?? null,
      sibgaValuation: moto.sibgaValuation ?? null,
      currency: "COP",
      status:
        moto.fasecoldaValue || moto.sibgaValuation
          ? "VERIFICADO"
          : "DESCONOCIDO",
      details: moto.valuationDetails ?? null,
    },
    sinister: {
      plate: moto.plate,
      hasSinister: (moto.sinisterCount ?? 0) > 0,
      sinisterCount: moto.sinisterCount ?? 0,
      records: moto.sinisterDetails ?? [],
      status: sinisterStatus,
    },
    picoYPlaca: {
      plate: moto.plate,
      hasRestrictionToday: false,
      city: moto.picoYPlacaCity || "Bogotá",
      message: cooldown.message,
    },
    syncedAt,
    source: "VERIFIK_OFFICIAL",
    ownershipVerified: Boolean(moto.isRuntVerified),
    runtUnavailable: false,
    runtMessage: cooldown.message,
  };
}
