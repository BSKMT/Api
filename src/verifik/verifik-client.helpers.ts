import { Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import type { EnvironmentConfig } from "../config/config.interface";
import { sanitizeForLog } from "../common/utils/log-redact.util";
import type {
  VerifikLookupResult,
  VerifikRuntLookupResult,
} from "./verifik.interfaces";
import { normalizeRuntVehicle } from "./verifik-runt.helpers";
import { normalizeIdentity } from "./verifik-identity.helpers";
import {
  executeVerifikFetch,
  extractVerifikRawError,
  isVerifikOutOfService409,
} from "./verifik-fetch.helper";

export const VALID_PLATE_PATTERN = /^[A-Z0-9]{5,9}$/;

export const RUNT_NOT_FOUND_MESSAGE =
  "No encontramos registros en el RUNT para la placa y el documento consultados. Verifica que la placa y el documento del propietario coincidan exactamente con la Licencia de Tránsito.";

export const RUNT_OWNER_DOC_REQUIRED_MESSAGE =
  "Para consultar esta motocicleta en el RUNT debes ingresar el tipo (CC, CE, PA o NIT) y número de documento del propietario que figura en la Licencia de Tránsito.";

export function sanitizePlate(plate: string): string {
  return (plate || "")
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "");
}

export async function fetchVerifikIdentity(
  configService: ConfigService<EnvironmentConfig>,
  logger: Logger,
  path: string,
  params: Record<string, string>,
): Promise<VerifikLookupResult> {
  const fetchResult = await executeVerifikFetch(
    configService,
    logger,
    path,
    params,
  );
  if (!fetchResult.ok) {
    return fetchResult;
  }

  const { response, body } = fetchResult;

  if (response.status === 404) {
    return {
      ok: false,
      reason: "not_found",
      message:
        "No encontramos registros para el documento. Verifica el número y la fecha de expedición.",
    };
  }

  if (response.status === 409) {
    if (isVerifikOutOfService409(body)) {
      logger.warn(
        `Verifik identity 409 out-of-service on ${path}: ${sanitizeForLog(extractVerifikRawError(body))}`,
      );
      return {
        ok: false,
        reason: "unavailable",
        message:
          "El registro oficial (Registraduría / Migración) presenta indisponibilidad temporal. Intenta de nuevo en unos minutos.",
        upstreamStatus: 409,
        upstreamCode: "endpoint_out_of_service",
      };
    }
    return {
      ok: false,
      reason: "invalid_input",
      message:
        "Los datos del documento no cumplen el formato requerido. Verifica el número y la fecha de expedición.",
      upstreamStatus: 409,
      upstreamCode: "invalid_input",
    };
  }

  if (response.status === 400 || response.status === 422) {
    return {
      ok: false,
      reason: "invalid_input",
      message:
        "El formato de los datos enviados no es válido. Verifica el número de documento e intenta de nuevo.",
      upstreamStatus: response.status,
      upstreamCode:
        response.status === 400 ? "bad_request" : "unprocessable_entity",
    };
  }

  if (response.status === 429) {
    logger.warn(`Verifik rate limit hit on ${path}`);
    return {
      ok: false,
      reason: "unavailable",
      message:
        "El servicio de verificación está saturado. Intenta de nuevo en unos minutos.",
      upstreamStatus: 429,
      upstreamCode: "rate_limited",
    };
  }

  if (!response.ok || !body.data) {
    const rawErr = sanitizeForLog(extractVerifikRawError(body));
    logger.error(`Verifik error ${response.status} on ${path}: ${rawErr}`);
    return {
      ok: false,
      reason: "unavailable",
      message: "La verificación de identidad no está disponible.",
      upstreamStatus: response.status,
      upstreamCode: rawErr.slice(0, 80),
    };
  }

  return {
    ok: true,
    record: normalizeIdentity(body.data, body.id),
  };
}

export async function fetchVerifikRuntVehicle(
  configService: ConfigService<EnvironmentConfig>,
  logger: Logger,
  path: string,
  params: Record<string, string>,
  ownershipVerified: boolean,
): Promise<VerifikRuntLookupResult> {
  const fetchResult = await executeVerifikFetch(
    configService,
    logger,
    path,
    params,
  );
  if (!fetchResult.ok) {
    return fetchResult;
  }

  const { response, body } = fetchResult;

  if (response.status === 404) {
    return {
      ok: false,
      reason: "not_found",
      message: RUNT_NOT_FOUND_MESSAGE,
    };
  }

  if (response.status === 409) {
    if (isVerifikOutOfService409(body)) {
      logger.warn(`Verifik RUNT 409 out-of-service on ${path}`);
      return {
        ok: false,
        reason: "unavailable",
        message:
          "La plataforma oficial del RUNT no está disponible o se encuentra en mantenimiento temporal.",
      };
    }
    logger.warn(
      `Verifik RUNT 409 validation on ${path}: ${sanitizeForLog(extractVerifikRawError(body))}`,
    );
    return {
      ok: false,
      reason: "invalid_input",
      message:
        "Los datos consultados (placa o documento) no cumplen el formato requerido por el RUNT.",
    };
  }

  if (response.status === 400 || response.status === 422) {
    return {
      ok: false,
      reason: "invalid_input",
      message: "El formato de la placa o documento no es válido para el RUNT.",
      upstreamStatus: response.status,
      upstreamCode:
        response.status === 400 ? "bad_request" : "unprocessable_entity",
    };
  }

  if (response.status === 429) {
    logger.warn(`Verifik rate limit hit on ${path}`);
    return {
      ok: false,
      reason: "unavailable",
      message:
        "El servicio de consulta RUNT está saturado. Intenta de nuevo en unos minutos.",
    };
  }

  if (!response.ok || !body.data) {
    logger.error(
      `Verifik RUNT error ${response.status} on ${path}: ${sanitizeForLog(extractVerifikRawError(body))}`,
    );
    const isUnavailable = response.status >= 500;
    const safeMessage = isUnavailable
      ? "La verificación con el RUNT no está disponible en este momento por mantenimiento de la fuente oficial."
      : "No fue posible consultar la motocicleta en el RUNT. Verifica la placa y el documento del propietario.";
    return {
      ok: false,
      reason: isUnavailable ? "unavailable" : "invalid_input",
      message: safeMessage,
    };
  }

  const payloadData = Array.isArray(body.data)
    ? (body.data[0] as Record<string, unknown>)
    : (body.data as Record<string, unknown>);

  return {
    ok: true,
    record: normalizeRuntVehicle(payloadData, body.id, params.plate || ""),
    ownershipVerified,
  };
}
