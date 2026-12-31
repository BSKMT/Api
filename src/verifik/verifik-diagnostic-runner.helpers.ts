import { Logger } from "@nestjs/common";
import type {
  VerifikDriverLicenseRecord,
  VerifikFinesRecord,
  VerifikFullDiagnosticRecord,
  VerifikRuntVehicleRecord,
  VerifikSinisterRecord,
  VerifikTaxesRecord,
  VerifikValuationRecord,
} from "./verifik.interfaces";
import { isVerifikAuthFailure } from "./verifik-fetch.helper";
import {
  calculatePicoYPlaca,
  normalizeValuation,
} from "./verifik-diagnostic.helpers";
import {
  buildUnavailableFinesRecord,
  buildUnavailableSinisterRecord,
  buildUnavailableTaxesRecord,
} from "./verifik-vehicle-queries.helpers";
import {
  parseDiagnosticTarget,
  resolveDiagnosticDriverDoc,
  resolveDiagnosticVehicleState,
  resolveRuntVehicle,
  type DiagnosticQueryInput,
  type VerifikDiagnosticOps,
} from "./verifik-diagnostic-context.helpers";

export type {
  DiagnosticQueryInput,
  VerifikDiagnosticOps,
} from "./verifik-diagnostic-context.helpers";

async function fetchSecondaryVehicleDiagnostics(
  ops: VerifikDiagnosticOps,
  params: {
    plate: string;
    vehicleYear: number | null;
    userDocType?: string;
    userDocHolder?: string;
    driverDocType: string;
    driverDocNumber: string;
    primerApellido?: string;
    skipPaidVehicleLookups: boolean;
    isUpstreamAuthFailure: boolean;
  },
): Promise<
  [
    VerifikFinesRecord,
    VerifikTaxesRecord,
    VerifikValuationRecord,
    VerifikSinisterRecord,
    VerifikDriverLicenseRecord | null,
  ]
> {
  const skipReasonText = params.isUpstreamAuthFailure
    ? "el servicio de verificación no está disponible temporalmente."
    : "el vehículo no figura en el RUNT.";

  const finesPromise = params.skipPaidVehicleLookups
    ? Promise.resolve(
        buildUnavailableFinesRecord(
          `Consulta SIMIT omitida porque ${skipReasonText}`,
        ),
      )
    : ops
        .getVehicleFines(params.plate)
        .catch(() =>
          buildUnavailableFinesRecord(
            "No fue posible consultar multas SIMIT en este momento.",
          ),
        );

  const taxesPromise = params.skipPaidVehicleLookups
    ? Promise.resolve(
        buildUnavailableTaxesRecord(
          params.plate,
          `Consulta de impuestos omitida porque ${skipReasonText}`,
        ),
      )
    : ops
        .getVehicleTaxes(params.plate, params.userDocType, params.userDocHolder)
        .catch(() =>
          buildUnavailableTaxesRecord(
            params.plate,
            "No fue posible consultar impuestos vehiculares en este momento.",
          ),
        );

  const valuationPromise = params.skipPaidVehicleLookups
    ? Promise.resolve(
        normalizeValuation(null, null, params.plate, params.vehicleYear),
      )
    : ops
        .getVehicleValuation(params.plate, {
          documentType: params.userDocType,
          documentNumber: params.userDocHolder,
          vehicleYear: params.vehicleYear,
        })
        .catch(() =>
          normalizeValuation(null, null, params.plate, params.vehicleYear),
        );

  const sinisterPromise = params.skipPaidVehicleLookups
    ? Promise.resolve(
        buildUnavailableSinisterRecord(
          params.plate,
          `Consulta de siniestros omitida porque ${skipReasonText}`,
        ),
      )
    : ops
        .getVehicleSinister(params.plate)
        .catch(() =>
          buildUnavailableSinisterRecord(
            params.plate,
            "No fue posible consultar siniestros Fasecolda en este momento.",
          ),
        );

  const licensePromise =
    params.driverDocNumber && !params.isUpstreamAuthFailure
      ? ops
          .getDriverLicense(
            params.driverDocType,
            params.driverDocNumber,
            params.primerApellido,
          )
          .catch(() => null)
      : Promise.resolve(null);

  return Promise.all([
    finesPromise,
    taxesPromise,
    valuationPromise,
    sinisterPromise,
    licensePromise,
  ]);
}

export interface ExecuteFullVehicleDiagnosticParams {
  queryKeyOrOptions: DiagnosticQueryInput;
  userDocHolder?: string;
  userDocType?: string;
  existingFallback?: Partial<VerifikRuntVehicleRecord>;
  primerApellido?: string;
  driverDoc?: { documentType?: string; documentNumber?: string } | null;
}

export async function executeFullVehicleDiagnostic(
  ops: VerifikDiagnosticOps,
  logger: Logger,
  params: ExecuteFullVehicleDiagnosticParams,
): Promise<VerifikFullDiagnosticRecord> {
  const {
    queryKeyOrOptions,
    userDocHolder,
    userDocType,
    existingFallback,
    primerApellido,
    driverDoc,
  } = params;
  const {
    plate: initialPlate,
    fallbackRecord,
    preverifiedVehicle,
  } = parseDiagnosticTarget(queryKeyOrOptions, existingFallback);

  const { vehicleResult, resolvedPlate } = preverifiedVehicle
    ? {
        vehicleResult: {
          ok: true as const,
          record: preverifiedVehicle.record,
          ownershipVerified: preverifiedVehicle.ownershipVerified,
        },
        resolvedPlate: preverifiedVehicle.record.plate || initialPlate,
      }
    : await resolveRuntVehicle(ops, initialPlate, userDocHolder, userDocType);

  const foundPlate = vehicleResult?.ok ? vehicleResult.record.plate : "";
  const plate = resolvedPlate || foundPlate || initialPlate;
  const { vehicle, runtUnavailable, runtMessage } =
    resolveDiagnosticVehicleState(logger, vehicleResult, plate, fallbackRecord);
  const { driverDocNumber, driverDocType } = resolveDiagnosticDriverDoc(
    driverDoc,
    userDocHolder,
    userDocType,
  );

  const isUpstreamAuthFailure =
    vehicleResult !== null &&
    !vehicleResult.ok &&
    isVerifikAuthFailure(vehicleResult.reason);
  const skipPaidVehicleLookups =
    runtUnavailable &&
    vehicleResult !== null &&
    !vehicleResult.ok &&
    (vehicleResult.reason === "not_found" || isUpstreamAuthFailure);

  const [fines, taxes, valuation, sinister, license] =
    await fetchSecondaryVehicleDiagnostics(ops, {
      plate,
      vehicleYear: vehicle.year,
      userDocType,
      userDocHolder,
      driverDocType,
      driverDocNumber,
      primerApellido,
      skipPaidVehicleLookups,
      isUpstreamAuthFailure,
    });

  const picoYPlaca = calculatePicoYPlaca(plate, "bogota");

  return {
    vehicle,
    fines,
    taxes,
    valuation,
    sinister,
    picoYPlaca,
    license,
    syncedAt: new Date().toISOString(),
    source: "VERIFIK_OFFICIAL",
    ownershipVerified: Boolean(
      vehicleResult?.ok && vehicleResult.ownershipVerified,
    ),
    runtUnavailable,
    runtMessage: runtUnavailable ? runtMessage : undefined,
  };
}
