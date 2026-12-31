import {
  BadRequestException,
  NotFoundException,
  ServiceUnavailableException,
} from "@nestjs/common";
import { evaluateSimitCooldown } from "./verifik-cooldown.helpers";
import {
  acquireRuntInFlightLock,
  enforceRuntUserThrottle,
  evaluateLockedSimitCooldown,
  getPlateCooldownTimestamp,
  recordPlateCooldownTimestamp,
  recordRuntUserAttempt,
  releaseRuntInFlightLock,
} from "./garage-runt-throttle.helpers";
import type { VerifikDiagnosticDeps } from "./garage-verifik-diagnostic.helpers";

/**
 * Dedicated single-endpoint SIMIT check protected by a strict 15-day MongoDB + KV cooldown.
 * Never invokes full RUNT/valuation/sinister endpoints, saving >80% in Verifik credits.
 */
export async function executeCheckMotorcycleSimit(
  deps: VerifikDiagnosticDeps,
  userId: string,
  motorcycleId: string,
) {
  const moto = await deps.motorcycleModel.findOne({
    _id: motorcycleId,
    userId,
  });
  if (!moto) throw new NotFoundException("Motocicleta no encontrada");

  // AUD-H07: Gate secondary paid Verifik SIMIT lookups on prior RUNT verification.
  if (!moto.isRuntVerified) {
    throw new BadRequestException(
      "Debes verificar primero la motocicleta con el RUNT antes de consultar multas en SIMIT.",
    );
  }

  const plateCooldownTs = await getPlateCooldownTimestamp(
    deps.throttle.kvCache,
    "simit",
    userId,
    moto.plate,
  );
  const cooldown = evaluateSimitCooldown(moto, Date.now(), plateCooldownTs);
  if (!cooldown.allowed) {
    return {
      success: true,
      servedFromCache: true,
      cooldown,
      finesCount: moto.finesCount ?? 0,
      finesTotalAmount: moto.finesTotalAmount ?? 0,
      finesStatus: moto.finesStatus ?? "DESCONOCIDO",
      finesLastCheckedAt: moto.finesLastCheckedAt,
      finesDetails: moto.finesDetails ?? [],
      message: cooldown.message,
    };
  }

  if (!deps.verifikService.isConfigured()) {
    throw new ServiceUnavailableException(
      "El servicio SIMIT no está disponible en este momento.",
    );
  }

  await enforceRuntUserThrottle(deps.throttle, userId);
  await acquireRuntInFlightLock(deps.throttle, userId);
  try {
    const { freshMoto, cooldown: lockedCooldown } =
      await evaluateLockedSimitCooldown(
        deps.motorcycleModel,
        deps.throttle.kvCache,
        userId,
        motorcycleId,
      );
    if (!freshMoto.isRuntVerified) {
      throw new BadRequestException(
        "Debes verificar primero la motocicleta con el RUNT antes de consultar multas en SIMIT.",
      );
    }
    if (!lockedCooldown.allowed) {
      return {
        success: true,
        servedFromCache: true,
        cooldown: lockedCooldown,
        finesCount: freshMoto.finesCount ?? 0,
        finesTotalAmount: freshMoto.finesTotalAmount ?? 0,
        finesStatus: freshMoto.finesStatus ?? "DESCONOCIDO",
        finesLastCheckedAt: freshMoto.finesLastCheckedAt,
        finesDetails: freshMoto.finesDetails ?? [],
        message: lockedCooldown.message,
      };
    }

    const fines = await deps.verifikService.getVehicleFines(freshMoto.plate);
    if (fines.status !== "DESCONOCIDO") {
      const checkedAt = new Date(fines.lastCheckedAt);
      freshMoto.finesCount = fines.totalFines;
      freshMoto.finesTotalAmount = fines.totalAmount;
      freshMoto.finesStatus = fines.status ?? "VERIFICADO";
      freshMoto.finesLastCheckedAt = checkedAt;
      freshMoto.finesDetails = fines.fines as unknown as Record<
        string,
        unknown
      >[];
      await freshMoto.save();
      await recordPlateCooldownTimestamp(
        deps.throttle.kvCache,
        "simit",
        userId,
        freshMoto.plate,
        checkedAt,
      );
      await recordRuntUserAttempt(deps.throttle, userId);
    }
    return {
      success: true,
      servedFromCache: false,
      cooldown: evaluateSimitCooldown(freshMoto),
      finesCount: freshMoto.finesCount ?? 0,
      finesTotalAmount: freshMoto.finesTotalAmount ?? 0,
      finesStatus: freshMoto.finesStatus ?? "DESCONOCIDO",
      finesLastCheckedAt: freshMoto.finesLastCheckedAt,
      finesDetails: freshMoto.finesDetails ?? [],
      message:
        fines.totalFines > 0
          ? `Se encontraron ${fines.totalFines} comparendo(s) en SIMIT/Movilidad.`
          : "Consulta oficial completada: sin multas registradas.",
    };
  } finally {
    await releaseRuntInFlightLock(deps.throttle, userId);
  }
}
