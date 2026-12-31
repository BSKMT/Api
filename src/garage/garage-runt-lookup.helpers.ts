import {
  BadRequestException,
  NotFoundException,
  ServiceUnavailableException,
} from "@nestjs/common";
import { createHash } from "node:crypto";
import type { Model } from "mongoose";
import type { GarageMotorcycleDocument } from "./schemas/garage-motorcycle.schema";
import type { UsersService } from "../users/users.service";
import type { VerifyRuntDto } from "./dto/verify-runt.dto";
import {
  RUNT_OWNER_DOC_REQUIRED_MESSAGE,
  type VerifikService,
} from "../verifik/verifik.service";
import { isVerifikAuthFailure } from "../verifik/verifik-fetch.helper";
import { RUNT_VEHICLE_ALLOWED_DOC_TYPES } from "../verifik/verifik-runt.helpers";
import type {
  VerifikRuntLookupResult,
  VerifikRuntVehicleRecord,
} from "../verifik/verifik.interfaces";
import { sanitizeForLog } from "../common/utils/log-redact.util";
import { executeVerifyMotorcycleWithRunt } from "./garage-runt.helpers";
import {
  VALID_RUNT_PLATE_PATTERN,
  isVerifikUpstreamFailure,
  maskDocumentNumber,
  resolveOwnerQueryDocument,
} from "./garage-runt-document.helpers";
import {
  acquireRuntInFlightLock,
  buildRuntUpstreamReporter,
  enforceRuntUserThrottle,
  recordRuntUserAttempt,
  releaseRuntInFlightLock,
  type RuntThrottleDeps,
} from "./garage-runt-throttle.helpers";

export interface RuntLookupDeps {
  motorcycleModel: Model<GarageMotorcycleDocument>;
  usersService: UsersService;
  verifikService: VerifikService;
  throttle: RuntThrottleDeps;
}

function buildPlateLookupCacheKey(
  userId: string,
  cleanPlate: string,
  cleanDocType: string,
  cleanDocNumber: string,
): string {
  const docKey = cleanDocNumber
    ? createHash("sha256").update(cleanDocNumber).digest("hex").slice(0, 12)
    : "plate";
  return `runt:plate:${userId}:${cleanPlate}:${cleanDocType}:${docKey}`;
}

function redactUnverifiedPlateRecord(
  res: Extract<VerifikRuntLookupResult, { ok: true }>,
): VerifikRuntVehicleRecord {
  if (res.ownershipVerified) {
    return res.record;
  }
  return {
    ...res.record,
    vinOrChassis: null,
    engineNumber: null,
    soat: res.record.soat ? { ...res.record.soat, policyNumber: null } : null,
  };
}

function throwPlateLookupFailure(
  throttle: RuntThrottleDeps,
  userId: string,
  cleanPlate: string,
  res: Extract<VerifikRuntLookupResult, { ok: false }>,
): never {
  if (
    isVerifikUpstreamFailure(res.reason) &&
    res.message !== RUNT_OWNER_DOC_REQUIRED_MESSAGE
  ) {
    buildRuntUpstreamReporter(
      throttle.securityAuditService,
      userId,
    )({
      plate: cleanPlate,
      reason: res.reason,
      upstreamStatus: res.upstreamStatus ?? null,
      upstreamCode: res.upstreamCode ?? null,
      path: "/api/garage/lookup-plate",
    });
    throw new ServiceUnavailableException(res.message);
  }
  throw new BadRequestException(res.message);
}

export async function resolveRuntLookup(
  verifikService: VerifikService,
  throttle: RuntThrottleDeps,
  userId: string,
  cleanPlate: string,
  cleanDocNumber: string,
  cleanDocType: string,
): Promise<VerifikRuntLookupResult> {
  if (
    typeof verifikService.isConfigured === "function" &&
    !verifikService.isConfigured()
  ) {
    return {
      ok: false,
      reason: "unavailable",
      message:
        "El servicio de verificación RUNT no está disponible en este momento.",
      upstreamCode: "not_configured",
    };
  }

  await enforceRuntUserThrottle(throttle, userId);
  await acquireRuntInFlightLock(throttle, userId);
  let shouldCountAttempt = false;
  try {
    let primaryFailure: VerifikRuntLookupResult | null = null;
    const canQueryOwnerBound =
      Boolean(cleanDocNumber) &&
      RUNT_VEHICLE_ALLOWED_DOC_TYPES.has(cleanDocType);

    if (canQueryOwnerBound) {
      const docResult = await verifikService.verifyRuntVehicle(
        cleanDocType,
        cleanDocNumber,
        cleanPlate,
      );
      if (
        docResult.ok ||
        isVerifikAuthFailure(docResult.reason) ||
        docResult.reason === "invalid_input" ||
        docResult.reason === "not_found"
      ) {
        shouldCountAttempt =
          docResult.ok ||
          docResult.reason === "not_found" ||
          docResult.reason === "invalid_input";
        return docResult;
      }
      primaryFailure = docResult;
      throttle.logger.warn(
        `RUNT query with plate ${sanitizeForLog(cleanPlate)} and document ${maskDocumentNumber(cleanDocNumber)} (${cleanDocType}) did not return vehicle: ${sanitizeForLog(docResult.message)}. Falling back to plate-only query.`,
      );
    }

    const plateResult =
      await verifikService.verifyRuntVehicleByPlate(cleanPlate);
    if (plateResult.ok) {
      shouldCountAttempt = true;
      return plateResult;
    }
    if (primaryFailure) {
      shouldCountAttempt =
        primaryFailure.reason === "not_found" ||
        primaryFailure.reason === "invalid_input";
      return primaryFailure;
    }
    if (plateResult.reason === "forbidden") {
      shouldCountAttempt = true;
      return {
        ok: false,
        reason: "forbidden",
        message: RUNT_OWNER_DOC_REQUIRED_MESSAGE,
      };
    }
    shouldCountAttempt =
      plateResult.reason === "not_found" ||
      plateResult.reason === "invalid_input";
    return plateResult;
  } finally {
    if (shouldCountAttempt) {
      await recordRuntUserAttempt(throttle, userId);
    }
    await releaseRuntInFlightLock(throttle, userId);
  }
}

export async function executeVerifyMotorcycleRuntFlow(
  deps: RuntLookupDeps,
  userId: string,
  motorcycleId: string,
  dto?: VerifyRuntDto,
) {
  const user = await deps.usersService.findById(userId);
  if (!user) {
    throw new NotFoundException("Usuario no encontrado");
  }

  const moto = await deps.motorcycleModel.findOne({
    _id: motorcycleId,
    userId,
  });
  if (!moto) {
    throw new NotFoundException("Motocicleta no encontrada");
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
    return await executeVerifyMotorcycleWithRunt(
      deps.verifikService,
      user,
      moto,
      dto,
      userId,
      deps.throttle.logger,
      buildRuntUpstreamReporter(deps.throttle.securityAuditService, userId),
    );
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

export async function executeLookupVehicleByPlate(
  deps: RuntLookupDeps,
  userId: string,
  plate: string,
  ownerDoc?: { documentType?: string; documentNumber?: string },
) {
  const cleanPlate = plate
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "");
  if (!VALID_RUNT_PLATE_PATTERN.test(cleanPlate)) {
    throw new BadRequestException(
      "La placa debe tener entre 5 y 9 caracteres alfanuméricos.",
    );
  }
  const user = await deps.usersService.findById(userId);
  if (!user) {
    throw new NotFoundException("Usuario no encontrado");
  }

  const { cleanDocType, cleanDocNumber, hasExplicitOwnerDoc } =
    resolveOwnerQueryDocument(user, ownerDoc);
  if (
    hasExplicitOwnerDoc &&
    (!RUNT_VEHICLE_ALLOWED_DOC_TYPES.has(cleanDocType) ||
      cleanDocNumber.length < 4)
  ) {
    throw new BadRequestException(
      "El documento del propietario para el RUNT debe ser CC, CE, PA o NIT con al menos 4 caracteres válidos.",
    );
  }

  const cacheKey = buildPlateLookupCacheKey(
    userId,
    cleanPlate,
    cleanDocType,
    cleanDocNumber,
  );
  if (deps.throttle.kvCache?.isAvailable()) {
    const cached = await deps.throttle.kvCache
      .get<VerifikRuntVehicleRecord>(cacheKey, true)
      .catch(() => null);
    if (cached) {
      return cached;
    }
  }

  const res = await resolveRuntLookup(
    deps.verifikService,
    deps.throttle,
    userId,
    cleanPlate,
    cleanDocNumber,
    cleanDocType,
  );
  if (!res.ok) {
    throwPlateLookupFailure(deps.throttle, userId, cleanPlate, res);
  }
  const record = redactUnverifiedPlateRecord(res);
  if (deps.throttle.kvCache?.isAvailable()) {
    await deps.throttle.kvCache
      .set(cacheKey, record, 600, true)
      .catch(() => {});
  }
  return record;
}
