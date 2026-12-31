import { Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import type { EnvironmentConfig } from "../config/config.interface";
import type {
  VerifikFinesRecord,
  VerifikSinisterRecord,
  VerifikTaxesRecord,
  VerifikValuationRecord,
} from "./verifik.interfaces";
import {
  BOGOTA_TAX_ALLOWED_DOC_TYPES,
  normalizeRuntDocumentNumber,
  normalizeRuntDocumentType,
  RUNT_VEHICLE_ALLOWED_DOC_TYPES,
} from "./verifik-runt.helpers";
import { executeVerifikFetch } from "./verifik-fetch.helper";
import {
  normalizeFines,
  normalizeSinister,
  normalizeTaxes,
  normalizeValuation,
} from "./verifik-diagnostic.helpers";
import { sanitizePlate, VALID_PLATE_PATTERN } from "./verifik-client.helpers";

export function buildUnavailableFinesRecord(
  message: string,
): VerifikFinesRecord {
  return {
    hasFines: false,
    totalFines: 0,
    totalAmount: 0,
    fines: [],
    lastCheckedAt: new Date().toISOString(),
    status: "DESCONOCIDO",
    message,
  };
}

export function buildUnavailableTaxesRecord(
  plate: string,
  message: string,
): VerifikTaxesRecord {
  return {
    plate,
    status: "DESCONOCIDO",
    pendingYears: [],
    totalAmount: 0,
    message,
  };
}

export function buildUnavailableSinisterRecord(
  plate: string,
  message: string,
): VerifikSinisterRecord {
  return {
    plate,
    hasSinister: false,
    sinisterCount: 0,
    records: [],
    status: "DESCONOCIDO",
    message,
  };
}

function evaluateFinesFetchOutcome(
  settled: PromiseSettledResult<
    Awaited<ReturnType<typeof executeVerifikFetch>>
  >,
): { succeeded: boolean; data: unknown } {
  if (settled.status !== "fulfilled" || !settled.value.ok) {
    return { succeeded: false, data: null };
  }
  const { response, body } = settled.value;
  if (response.ok) {
    return { succeeded: true, data: body.data ?? body.value ?? null };
  }
  if (response.status === 404) {
    return { succeeded: true, data: null };
  }
  return { succeeded: false, data: null };
}

export async function queryVehicleFines(
  configService: ConfigService<EnvironmentConfig>,
  logger: Logger,
  plate: string,
): Promise<VerifikFinesRecord> {
  const cleanPlate = sanitizePlate(plate);
  if (!VALID_PLATE_PATTERN.test(cleanPlate)) {
    return buildUnavailableFinesRecord(
      "Formato de placa inválido para consulta SIMIT.",
    );
  }

  // Official plate-based SIMIT endpoint is /v2/co/simit/consultar/placa
  // (/v2/co/simit/comparendos requires documentType+documentNumber, not plate).
  const [simitRes, bogotaRes] = await Promise.allSettled([
    executeVerifikFetch(configService, logger, "/v2/co/simit/consultar/placa", {
      plate: cleanPlate,
    }),
    executeVerifikFetch(configService, logger, "/v2/co/bogota/vehicle/fines", {
      plate: cleanPlate,
    }),
  ]);

  const simitOutcome = evaluateFinesFetchOutcome(simitRes);
  const bogotaOutcome = evaluateFinesFetchOutcome(bogotaRes);

  if (!simitOutcome.succeeded && !bogotaOutcome.succeeded) {
    return buildUnavailableFinesRecord(
      "Las plataformas SIMIT y Movilidad Bogotá no están disponibles en este momento.",
    );
  }

  const simitFines = normalizeFines(simitOutcome.data);
  const bogotaFines = normalizeFines(bogotaOutcome.data);

  const combinedFines = [...simitFines.fines];
  for (const f of bogotaFines.fines) {
    if (!combinedFines.some((x) => x.id && x.id === f.id)) {
      combinedFines.push(f);
    }
  }

  const totalAmount = combinedFines.reduce(
    (acc, curr) => acc + (curr.amount || 0),
    0,
  );

  const status: VerifikFinesRecord["status"] =
    simitOutcome.succeeded && bogotaOutcome.succeeded
      ? "VERIFICADO"
      : "PARCIAL";

  return {
    hasFines: combinedFines.length > 0,
    totalFines: combinedFines.length,
    totalAmount,
    fines: combinedFines,
    lastCheckedAt: new Date().toISOString(),
    status,
  };
}

export async function queryVehicleTaxes(
  configService: ConfigService<EnvironmentConfig>,
  logger: Logger,
  plate: string,
  documentType?: string,
  documentNumber?: string,
): Promise<VerifikTaxesRecord> {
  const cleanPlate = sanitizePlate(plate);
  const cleanDocType = documentType
    ? normalizeRuntDocumentType(documentType)
    : "";
  const cleanDocNumber = cleanDocType
    ? normalizeRuntDocumentNumber(cleanDocType, documentNumber)
    : "";

  // Official Verifik docs: /v2/co/bogota/vehicle/tax REQUIRES plate, documentType (CC|NIT), documentNumber.
  if (
    !VALID_PLATE_PATTERN.test(cleanPlate) ||
    !BOGOTA_TAX_ALLOWED_DOC_TYPES.has(cleanDocType) ||
    !cleanDocNumber
  ) {
    return buildUnavailableTaxesRecord(
      cleanPlate,
      "La consulta de impuestos distritales de Bogotá requiere placa y documento del propietario (CC o NIT).",
    );
  }

  const fetchResult = await executeVerifikFetch(
    configService,
    logger,
    "/v2/co/bogota/vehicle/tax",
    {
      plate: cleanPlate,
      documentType: cleanDocType,
      documentNumber: cleanDocNumber,
    },
  );

  if (!fetchResult.ok || !fetchResult.response.ok || !fetchResult.body.data) {
    return buildUnavailableTaxesRecord(
      cleanPlate,
      "La plataforma de impuestos distritales no está disponible en este momento para verificar el estado de cuenta.",
    );
  }

  return normalizeTaxes(fetchResult.body.data, cleanPlate);
}

export async function queryVehicleValuation(
  configService: ConfigService<EnvironmentConfig>,
  logger: Logger,
  plate: string,
  options?: {
    documentType?: string;
    documentNumber?: string;
    vehicleYear?: number | null;
  },
): Promise<VerifikValuationRecord> {
  const cleanPlate = sanitizePlate(plate);
  if (!VALID_PLATE_PATTERN.test(cleanPlate)) {
    return normalizeValuation(null, null, cleanPlate, options?.vehicleYear);
  }
  const sibgaParams: Record<string, string> = { plate: cleanPlate };
  if (options?.documentType && options?.documentNumber) {
    const cleanDocType = normalizeRuntDocumentType(options.documentType);
    const cleanDocNum = normalizeRuntDocumentNumber(
      cleanDocType,
      options.documentNumber,
    );
    // Official SIBGA docs: documentType & documentNumber must be sent together (CC|CE|PA|NIT)
    if (RUNT_VEHICLE_ALLOWED_DOC_TYPES.has(cleanDocType) && cleanDocNum) {
      sibgaParams.documentType = cleanDocType;
      sibgaParams.documentNumber = cleanDocNum;
    }
  }

  const [fasecoldaRes, sibgaRes] = await Promise.allSettled([
    executeVerifikFetch(
      configService,
      logger,
      "/v2/co/fasecolda/values-by-plate",
      { plate: cleanPlate },
    ),
    executeVerifikFetch(
      configService,
      logger,
      "/v2/co/sibga/valuation",
      sibgaParams,
    ),
  ]);

  const rawF =
    fasecoldaRes.status === "fulfilled" &&
    fasecoldaRes.value.ok &&
    fasecoldaRes.value.response.ok
      ? fasecoldaRes.value.body.data
      : null;
  const rawS =
    sibgaRes.status === "fulfilled" &&
    sibgaRes.value.ok &&
    sibgaRes.value.response.ok
      ? sibgaRes.value.body.data
      : null;

  return normalizeValuation(rawF, rawS, cleanPlate, options?.vehicleYear);
}

export async function queryVehicleSinister(
  configService: ConfigService<EnvironmentConfig>,
  logger: Logger,
  plate: string,
): Promise<VerifikSinisterRecord> {
  const cleanPlate = sanitizePlate(plate);
  if (!VALID_PLATE_PATTERN.test(cleanPlate)) {
    return buildUnavailableSinisterRecord(
      cleanPlate,
      "Formato de placa inválido para consulta de siniestros.",
    );
  }

  const fetchResult = await executeVerifikFetch(
    configService,
    logger,
    "/v2/co/fasecolda/sinister",
    { plate: cleanPlate },
  );

  if (!fetchResult.ok || !fetchResult.response.ok || !fetchResult.body.data) {
    return buildUnavailableSinisterRecord(
      cleanPlate,
      "La plataforma de consulta de siniestros no se encuentra disponible temporalmente.",
    );
  }

  return normalizeSinister(fetchResult.body.data, cleanPlate);
}
