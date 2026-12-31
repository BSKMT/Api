import { BadRequestException, Logger } from "@nestjs/common";
import { sanitizeForLog } from "../common/utils/log-redact.util";
import type {
  VerifikDriverLicenseRecord,
  VerifikFinesRecord,
  VerifikRuntLookupResult,
  VerifikRuntVehicleRecord,
  VerifikSinisterRecord,
  VerifikTaxesRecord,
  VerifikValuationRecord,
} from "./verifik.interfaces";
import {
  normalizeRuntDocumentType,
  RUNT_VEHICLE_ALLOWED_DOC_TYPES,
} from "./verifik-runt.helpers";
import { isVerifikAuthFailure } from "./verifik-fetch.helper";
import {
  RUNT_OWNER_DOC_REQUIRED_MESSAGE,
  sanitizePlate,
} from "./verifik-client.helpers";

export type DiagnosticQueryInput =
  | string
  | {
      plate: string;
      fallbackRecord?: Partial<VerifikRuntVehicleRecord>;
      preverifiedVehicle?: {
        record: VerifikRuntVehicleRecord;
        ownershipVerified: boolean;
      };
    };

export interface VerifikDiagnosticOps {
  verifyRuntVehicle: (
    documentType: string,
    documentNumber: string,
    plate: string,
  ) => Promise<VerifikRuntLookupResult>;
  verifyRuntVehicleByPlate: (plate: string) => Promise<VerifikRuntLookupResult>;
  getVehicleFines: (plate: string) => Promise<VerifikFinesRecord>;
  getVehicleTaxes: (
    plate: string,
    documentType?: string,
    documentNumber?: string,
  ) => Promise<VerifikTaxesRecord>;
  getVehicleValuation: (
    plate: string,
    options?: {
      documentType?: string;
      documentNumber?: string;
      vehicleYear?: number | null;
    },
  ) => Promise<VerifikValuationRecord>;
  getVehicleSinister: (plate: string) => Promise<VerifikSinisterRecord>;
  getDriverLicense: (
    documentType: string,
    documentNumber: string,
    primerApellido?: string,
  ) => Promise<VerifikDriverLicenseRecord>;
}

export interface DiagnosticTargetParams {
  plate: string;
  fallbackRecord?: Partial<VerifikRuntVehicleRecord>;
  preverifiedVehicle?: {
    record: VerifikRuntVehicleRecord;
    ownershipVerified: boolean;
  };
}

export function parseDiagnosticTarget(
  queryKeyOrOptions: DiagnosticQueryInput,
  existingFallback?: Partial<VerifikRuntVehicleRecord>,
): DiagnosticTargetParams {
  if (typeof queryKeyOrOptions === "object" && queryKeyOrOptions !== null) {
    return {
      plate: sanitizePlate(queryKeyOrOptions.plate),
      fallbackRecord: queryKeyOrOptions.fallbackRecord || existingFallback,
      preverifiedVehicle: queryKeyOrOptions.preverifiedVehicle,
    };
  }

  return {
    plate: sanitizePlate(String(queryKeyOrOptions || "")),
    fallbackRecord: existingFallback,
  };
}

export function buildFallbackVehicleRecord(
  plate: string,
  fallbackRecord?: Partial<VerifikRuntVehicleRecord>,
): VerifikRuntVehicleRecord {
  return {
    plate,
    brand: fallbackRecord?.brand ?? null,
    modelLine: fallbackRecord?.modelLine ?? null,
    year: fallbackRecord?.year ?? null,
    displacementCc: fallbackRecord?.displacementCc ?? null,
    color: fallbackRecord?.color ?? null,
    serviceType: fallbackRecord?.serviceType ?? "PARTICULAR",
    classType: fallbackRecord?.classType ?? "MOTOCICLETA",
    engineNumber: fallbackRecord?.engineNumber ?? null,
    vinOrChassis: fallbackRecord?.vinOrChassis ?? null,
    soat: fallbackRecord?.soat ?? null,
    rtm: fallbackRecord?.rtm ?? null,
    verifikId: null,
  };
}

export async function resolveRuntVehicle(
  ops: VerifikDiagnosticOps,
  plate: string,
  userDocHolder?: string,
  userDocType?: string,
): Promise<{
  vehicleResult: VerifikRuntLookupResult | null;
  resolvedPlate: string;
}> {
  let vehicleResult: VerifikRuntLookupResult | null = null;
  const resolvedPlate = plate;

  if (plate && userDocHolder) {
    const normalizedType = normalizeRuntDocumentType(userDocType ?? "CC");
    if (RUNT_VEHICLE_ALLOWED_DOC_TYPES.has(normalizedType)) {
      const docResult = await ops.verifyRuntVehicle(
        normalizedType,
        userDocHolder,
        plate,
      );
      if (
        docResult.ok ||
        isVerifikAuthFailure(docResult.reason) ||
        docResult.reason === "invalid_input" ||
        docResult.reason === "not_found"
      ) {
        return { vehicleResult: docResult, resolvedPlate };
      }
      vehicleResult = docResult;
    }
  }

  if (plate) {
    const plateResult = await ops.verifyRuntVehicleByPlate(plate);
    if (plateResult.ok) {
      return { vehicleResult: plateResult, resolvedPlate };
    }
    vehicleResult ??=
      plateResult.reason === "forbidden"
        ? {
            ok: false,
            reason: "forbidden",
            message: RUNT_OWNER_DOC_REQUIRED_MESSAGE,
          }
        : plateResult;
  }

  return { vehicleResult, resolvedPlate };
}

export function resolveDiagnosticDriverDoc(
  driverDoc:
    { documentType?: string; documentNumber?: string } | null | undefined,
  userDocHolder?: string,
  userDocType?: string,
): { driverDocNumber: string; driverDocType: string } {
  // Strictly isolate the driver's license lookup from the motorcycle owner's document:
  // whenever `driverDoc` is explicitly passed (including `null`), NEVER fall back to
  // `userDocHolder` (which may belong to a third-party Licencia de Tránsito owner).
  if (driverDoc !== undefined) {
    return {
      driverDocNumber: driverDoc?.documentNumber?.trim() || "",
      driverDocType: driverDoc?.documentType ?? "CC",
    };
  }
  return {
    driverDocNumber: userDocHolder?.trim() || "",
    driverDocType: userDocType ?? "CC",
  };
}

export function resolveDiagnosticVehicleState(
  logger: Logger,
  vehicleResult: VerifikRuntLookupResult | null,
  plate: string,
  fallbackRecord?: Partial<VerifikRuntVehicleRecord>,
): {
  vehicle: VerifikRuntVehicleRecord;
  runtUnavailable: boolean;
  runtMessage?: string;
} {
  if (vehicleResult?.ok) {
    return { vehicle: vehicleResult.record, runtUnavailable: false };
  }
  const runtMessage =
    vehicleResult?.message ||
    "La verificación con el RUNT no está disponible en este momento.";
  if (!plate) {
    throw new BadRequestException(
      `No fue posible consultar el vehículo en Verifik RUNT: ${runtMessage}`,
    );
  }
  logger.warn(
    `Verifik RUNT lookup failed for plate ${sanitizeForLog(plate)}: ${sanitizeForLog(runtMessage)}. Fallback record used to continue diagnostics.`,
  );
  return {
    vehicle: buildFallbackVehicleRecord(plate, fallbackRecord),
    runtUnavailable: true,
    runtMessage,
  };
}
