import {
  BadRequestException,
  NotFoundException,
  ServiceUnavailableException,
} from "@nestjs/common";
import type { Model } from "mongoose";
import type { GarageMotorcycleDocument } from "./schemas/garage-motorcycle.schema";
import type { UsersService } from "../users/users.service";
import type { VerifyRuntDto } from "./dto/verify-runt.dto";
import type { VerifikService } from "../verifik/verifik.service";
import type { VerifikFullDiagnosticRecord } from "../verifik/verifik.interfaces";
import {
  buildCachedFullDiagnosticFromMoto,
  evaluateFullVerifikCooldown,
} from "./verifik-cooldown.helpers";
import {
  executeSyncMotorcycleWithVerifik,
  extractUserPrimerApellido,
  resolveAuthenticatedDriverDocument,
  resolveUserDocumentForRunt,
} from "./garage-runt.helpers";
import {
  acquireRuntInFlightLock,
  buildRuntUpstreamReporter,
  enforceRuntUserThrottle,
  evaluateLockedFullCooldown,
  getPlateCooldownTimestamp,
  recordPlateCooldownTimestamp,
  recordRuntUserAttempt,
  releaseRuntInFlightLock,
  type RuntThrottleDeps,
} from "./garage-runt-throttle.helpers";

export interface VerifikDiagnosticDeps {
  motorcycleModel: Model<GarageMotorcycleDocument>;
  usersService: UsersService;
  verifikService: VerifikService;
  throttle: RuntThrottleDeps;
}

export async function executeGetMotorcycleDiagnostic(
  deps: VerifikDiagnosticDeps,
  userId: string,
  motorcycleId: string,
) {
  const user = await deps.usersService.findById(userId);
  if (!user) throw new NotFoundException("Usuario no encontrado");

  const moto = await deps.motorcycleModel.findOne({
    _id: motorcycleId,
    userId,
  });
  if (!moto) throw new NotFoundException("Motocicleta no encontrada");

  // AUD-H07: Gate secondary paid Verifik diagnostics on prior RUNT verification.
  if (!moto.isRuntVerified) {
    throw new BadRequestException(
      "Debes verificar primero la motocicleta con el RUNT antes de consultar el diagnóstico completo.",
    );
  }

  const cacheKey = `diag:verifik:${userId}:${moto.plate}`;
  if (deps.throttle.kvCache?.isAvailable()) {
    const cached = await deps.throttle.kvCache
      .get<VerifikFullDiagnosticRecord>(cacheKey, true)
      .catch(() => null);
    if (cached) {
      return cached;
    }
  }

  // SEC-01: Enforce 30-day Verifik cooldown (with per-plate KV fallback) on GET /diagnostic too.
  const plateCooldownTs = await getPlateCooldownTimestamp(
    deps.throttle.kvCache,
    "full",
    userId,
    moto.plate,
  );
  const preCooldown = evaluateFullVerifikCooldown(
    moto,
    Date.now(),
    plateCooldownTs,
  );
  if (!preCooldown.allowed) {
    return buildCachedFullDiagnosticFromMoto(moto, preCooldown);
  }

  if (!deps.verifikService.isConfigured()) {
    throw new ServiceUnavailableException(
      "El servicio de diagnóstico vehicular no está disponible en este momento.",
    );
  }

  await enforceRuntUserThrottle(deps.throttle, userId);
  await acquireRuntInFlightLock(deps.throttle, userId);

  let shouldCountAttempt = false;
  try {
    const { freshMoto, cooldown: lockedCooldown } =
      await evaluateLockedFullCooldown(
        deps.motorcycleModel,
        deps.throttle.kvCache,
        userId,
        motorcycleId,
      );
    if (!lockedCooldown.allowed) {
      return buildCachedFullDiagnosticFromMoto(freshMoto, lockedCooldown);
    }

    const { documentType: docType, documentNumber: docHolder } =
      resolveUserDocumentForRunt(user, undefined, freshMoto);
    const authenticatedDriverDoc = resolveAuthenticatedDriverDocument(user);
    const diagnostic = await deps.verifikService.getFullVehicleDiagnostic(
      {
        plate: freshMoto.plate,
        fallbackRecord: {
          plate: freshMoto.plate,
          brand: freshMoto.brand,
          modelLine: freshMoto.modelLine,
          year: freshMoto.year,
          displacementCc: freshMoto.displacementCc,
          color: freshMoto.color,
          vinOrChassis: freshMoto.vinOrEngineNumber ?? undefined,
        },
      },
      docHolder || undefined,
      docType,
      undefined,
      extractUserPrimerApellido(user),
      authenticatedDriverDoc,
    );
    shouldCountAttempt =
      !diagnostic.runtUnavailable ||
      diagnostic.fines.status !== "DESCONOCIDO" ||
      diagnostic.taxes.status !== "DESCONOCIDO" ||
      diagnostic.sinister.status !== "DESCONOCIDO" ||
      diagnostic.valuation.status !== "DESCONOCIDO";
    if (shouldCountAttempt) {
      const syncedNow = new Date();
      freshMoto.fullDiagnosticLastSyncedAt = syncedNow;
      await freshMoto.save();
      await recordPlateCooldownTimestamp(
        deps.throttle.kvCache,
        "full",
        userId,
        freshMoto.plate,
        syncedNow,
      );
    }
    if (!diagnostic.runtUnavailable && deps.throttle.kvCache?.isAvailable()) {
      await deps.throttle.kvCache
        .set(cacheKey, diagnostic, 900, true)
        .catch(() => {});
    }
    return diagnostic;
  } finally {
    if (shouldCountAttempt) {
      await recordRuntUserAttempt(deps.throttle, userId);
    }
    await releaseRuntInFlightLock(deps.throttle, userId);
  }
}

export async function executeSyncMotorcycleVerifikFlow(
  deps: VerifikDiagnosticDeps,
  userId: string,
  motorcycleId: string,
  dto?: VerifyRuntDto,
) {
  const user = await deps.usersService.findById(userId);
  if (!user) throw new NotFoundException("Usuario no encontrado");

  const moto = await deps.motorcycleModel.findOne({
    _id: motorcycleId,
    userId,
  });
  if (!moto) throw new NotFoundException("Motocicleta no encontrada");

  // SEC-01: 30-day cooldown + per-plate KV check prevents plate-swap resets and manual-date bypass.
  const plateCooldownTs = await getPlateCooldownTimestamp(
    deps.throttle.kvCache,
    "full",
    userId,
    moto.plate,
  );
  const cooldown = evaluateFullVerifikCooldown(
    moto,
    Date.now(),
    plateCooldownTs,
  );
  if (!cooldown.allowed) {
    return {
      success: true,
      servedFromCache: true,
      cooldown,
      motorcycle: moto,
      runtUnavailable: false,
      runtMessage: cooldown.message,
    };
  }

  if (!deps.verifikService.isConfigured()) {
    throw new ServiceUnavailableException(
      "El servicio de verificación RUNT no está disponible en este momento.",
    );
  }

  await enforceRuntUserThrottle(deps.throttle, userId);
  await acquireRuntInFlightLock(deps.throttle, userId);
  let shouldCountAttempt = true;
  try {
    const { freshMoto, cooldown: lockedCooldown } =
      await evaluateLockedFullCooldown(
        deps.motorcycleModel,
        deps.throttle.kvCache,
        userId,
        motorcycleId,
      );
    if (!lockedCooldown.allowed) {
      shouldCountAttempt = false;
      return {
        success: true,
        servedFromCache: true,
        cooldown: lockedCooldown,
        motorcycle: freshMoto,
        runtUnavailable: false,
        runtMessage: lockedCooldown.message,
      };
    }

    const result = await executeSyncMotorcycleWithVerifik(
      deps.verifikService,
      user,
      freshMoto,
      dto,
      userId,
      deps.throttle.logger,
      buildRuntUpstreamReporter(deps.throttle.securityAuditService, userId),
    );
    if (freshMoto.fullDiagnosticLastSyncedAt) {
      await recordPlateCooldownTimestamp(
        deps.throttle.kvCache,
        "full",
        userId,
        freshMoto.plate,
        new Date(freshMoto.fullDiagnosticLastSyncedAt),
      );
    }
    if (deps.throttle.kvCache?.isAvailable()) {
      await deps.throttle.kvCache
        .delete(`diag:verifik:${userId}:${freshMoto.plate}`, true)
        .catch(() => {});
    }
    return {
      ...result,
      servedFromCache: false,
      cooldown: evaluateFullVerifikCooldown(freshMoto),
    };
  } catch (err: unknown) {
    if (err instanceof ServiceUnavailableException) {
      shouldCountAttempt = false;
    }
    throw err;
  } finally {
    if (shouldCountAttempt) {
      await recordRuntUserAttempt(deps.throttle, userId);
    }
    await releaseRuntInFlightLock(deps.throttle, userId);
  }
}
