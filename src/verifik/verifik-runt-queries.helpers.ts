import { Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import type { EnvironmentConfig } from "../config/config.interface";
import type {
  VerifikDriverLicenseRecord,
  VerifikRuntLookupResult,
} from "./verifik.interfaces";
import {
  normalizeRuntDocumentNumber,
  normalizeRuntDocumentType,
  RUNT_DRIVER_ALLOWED_DOC_TYPES,
  RUNT_VEHICLE_ALLOWED_DOC_TYPES,
} from "./verifik-runt.helpers";
import { executeVerifikFetch } from "./verifik-fetch.helper";
import { normalizeDriverLicense } from "./verifik-diagnostic.helpers";
import {
  fetchVerifikRuntVehicle,
  sanitizePlate,
  VALID_PLATE_PATTERN,
} from "./verifik-client.helpers";

export async function verifyRuntVehicleLookup(
  configService: ConfigService<EnvironmentConfig>,
  logger: Logger,
  documentType: string,
  documentNumber: string,
  plate: string,
): Promise<VerifikRuntLookupResult> {
  const cleanDocType = normalizeRuntDocumentType(documentType);
  const cleanDocNumber = normalizeRuntDocumentNumber(
    cleanDocType,
    documentNumber,
  );
  const cleanPlate = sanitizePlate(plate);

  if (!VALID_PLATE_PATTERN.test(cleanPlate)) {
    return {
      ok: false,
      reason: "invalid_input",
      message: "La placa debe tener entre 5 y 9 caracteres alfanuméricos.",
    };
  }

  if (!RUNT_VEHICLE_ALLOWED_DOC_TYPES.has(cleanDocType) || !cleanDocNumber) {
    return {
      ok: false,
      reason: "invalid_input",
      message:
        "El RUNT vehicular solo admite documentos tipo CC, CE, PA o NIT con número válido.",
    };
  }

  // 1. Primary: /v2/co/runt/vehicle-by-plate (official full RUNT record with SOAT & RTM)
  const primaryResult = await fetchVerifikRuntVehicle(
    configService,
    logger,
    "/v2/co/runt/vehicle-by-plate",
    {
      documentType: cleanDocType,
      documentNumber: cleanDocNumber,
      plate: cleanPlate,
    },
    true,
  );

  if (primaryResult.ok) {
    return primaryResult;
  }

  // 2. Fallback to /v2/co/runt/vehiculo ONLY when primary is temporarily unavailable.
  // Never chain paid RUNT calls on 404 NotFound (Verifik bills 404 on every RUNT route).
  if (primaryResult.reason === "unavailable") {
    const basicResult = await fetchVerifikRuntVehicle(
      configService,
      logger,
      "/v2/co/runt/vehiculo",
      {
        documentType: cleanDocType,
        documentNumber: cleanDocNumber,
        plate: cleanPlate,
      },
      true,
    );
    if (basicResult.ok) {
      return basicResult;
    }
  }

  // Do NOT silently fall back to plate-only here (H-02/H-03):
  // callers that need non-ownership plate lookup call verifyRuntVehicleByPlate() explicitly.
  return primaryResult;
}

export async function verifyRuntVehicleOwnersLookup(
  configService: ConfigService<EnvironmentConfig>,
  logger: Logger,
  plate: string,
): Promise<VerifikRuntLookupResult> {
  const cleanPlate = sanitizePlate(plate);
  if (!VALID_PLATE_PATTERN.test(cleanPlate)) {
    return {
      ok: false,
      reason: "invalid_input",
      message: "La placa debe tener entre 5 y 9 caracteres alfanuméricos.",
    };
  }
  return fetchVerifikRuntVehicle(
    configService,
    logger,
    "/v2/co/runt/vehiculo/owners",
    { plate: cleanPlate },
    false,
  );
}

export async function verifyRuntVehicleByPlateLookup(
  configService: ConfigService<EnvironmentConfig>,
  logger: Logger,
  plate: string,
): Promise<VerifikRuntLookupResult> {
  const cleanPlate = sanitizePlate(plate);
  if (!VALID_PLATE_PATTERN.test(cleanPlate)) {
    return {
      ok: false,
      reason: "invalid_input",
      message: "La placa debe tener entre 5 y 9 caracteres alfanuméricos.",
    };
  }

  // Official plate-only lookup. Never auto-fallback to /v2/co/runt/vehiculo/owners
  // (6 credits / 20x cost + exposes historical third-party owner PII).
  return fetchVerifikRuntVehicle(
    configService,
    logger,
    "/v2/co/runt/vehicle-by-plate-only",
    { plate: cleanPlate },
    false,
  );
}

export async function queryDriverLicense(
  configService: ConfigService<EnvironmentConfig>,
  logger: Logger,
  documentType: string,
  documentNumber: string,
  primerApellido?: string,
): Promise<VerifikDriverLicenseRecord> {
  const cleanDocType = normalizeRuntDocumentType(documentType);
  const cleanDocNumber = normalizeRuntDocumentNumber(
    cleanDocType,
    documentNumber,
  );

  if (!RUNT_DRIVER_ALLOWED_DOC_TYPES.has(cleanDocType) || !cleanDocNumber) {
    return {
      documentNumber: cleanDocNumber,
      documentType: cleanDocType,
      status: "NO_REGISTRA",
      categories: [],
      expeditionDate: null,
      expiryDate: null,
    };
  }

  const cleanSurname =
    (primerApellido ?? "")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .trim()
      .split(/\s+/)[0]
      ?.toUpperCase() ?? "";
  const hasSurname = cleanSurname.length >= 2;

  // Official Verifik docs: PA (passport) strictly requires primerApellido.
  if (cleanDocType === "PA" && !hasSurname) {
    return {
      documentNumber: cleanDocNumber,
      documentType: cleanDocType,
      status: "DESCONOCIDO",
      categories: [],
      expeditionDate: null,
      expiryDate: null,
    };
  }

  // Use Basic v3 endpoint when primerApellido is known (billed at Basic rate, not Premium).
  const endpoint = hasSurname
    ? "/v3/co/runt/conductor"
    : "/v2/co/runt/conductor";
  const params: Record<string, string> = {
    documentType: cleanDocType,
    documentNumber: cleanDocNumber,
    ...(hasSurname ? { primerApellido: cleanSurname } : {}),
  };

  const fetchResult = await executeVerifikFetch(
    configService,
    logger,
    endpoint,
    params,
  );

  if (!fetchResult.ok) {
    return {
      documentNumber: cleanDocNumber,
      documentType: cleanDocType,
      status: "DESCONOCIDO",
      categories: [],
      expeditionDate: null,
      expiryDate: null,
    };
  }

  // Verifik returns HTTP 404 OR HTTP 200 with `data: null` when a citizen has no
  // RUNT driver license record — classify both honestly as NO_REGISTRA (not a 5xx error).
  if (
    fetchResult.response.status === 404 ||
    (fetchResult.response.ok && !fetchResult.body.data)
  ) {
    return {
      documentNumber: cleanDocNumber,
      documentType: cleanDocType,
      status: "NO_REGISTRA",
      categories: [],
      expeditionDate: null,
      expiryDate: null,
    };
  }

  if (!fetchResult.response.ok) {
    return {
      documentNumber: cleanDocNumber,
      documentType: cleanDocType,
      status: "DESCONOCIDO",
      categories: [],
      expeditionDate: null,
      expiryDate: null,
    };
  }

  return normalizeDriverLicense(
    fetchResult.body.data,
    cleanDocType,
    cleanDocNumber,
  );
}
