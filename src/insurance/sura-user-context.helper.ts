import { BadRequestException } from "@nestjs/common";
import type { UserDocument } from "../users/schemas/user.schema";
import { findDaneCityByName } from "./sura-dane-catalog";
import {
  formatSuraLocalDateTime,
  mapDocumentTypeToSura,
  normalizeSuraPhoneDigits,
  sanitizeSuraNameToken,
} from "./sura-mappers.helper";
import type { SuraContactPayload } from "./sura.types";

export interface ExtractedUserInsuranceIdentity {
  suraDocumentType: string;
  bskDocumentType: string;
  documentNumber: string;
  primerNombre: string;
  segundoNombre?: string;
  primerApellido: string;
  segundoApellido?: string;
  fechaNacimiento?: string;
  fechaExpedicionDocumento?: string;
  celular: string;
  correoElectronico: string;
  defaultAddress?: string;
  defaultCityCode: string;
  defaultDepartmentCode: string;
}

function readStr(
  source: Record<string, unknown> | undefined,
  key: string,
): string {
  const val = source?.[key];
  return typeof val === "string" ? val.trim() : "";
}

function splitNamePair(full: string): [string, string | undefined] {
  const parts = full.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return ["", undefined];
  if (parts.length === 1) return [parts[0], undefined];
  return [parts[0], parts.slice(1).join(" ")];
}

export function extractVerifiedUserInsuranceIdentity(
  user: UserDocument,
): ExtractedUserInsuranceIdentity {
  const personal: Record<string, unknown> =
    user.profile?.["datos-personales"] ?? {};
  const contacto: Record<string, unknown> = user.profile?.["contacto"] ?? {};
  const kyc = user.identityVerification;

  const rawDocType =
    kyc?.documentType || readStr(personal, "tipoDocumento") || "CC";
  const rawDocNum = kyc?.documentNumber || readStr(personal, "numeroDocumento");
  const cleanDocNum = rawDocNum.replace(/[^A-Za-z0-9]/g, "").toUpperCase();

  if (!cleanDocNum || cleanDocNum.length < 3) {
    throw new BadRequestException(
      "Tu perfil no tiene un número de documento verificado válido para cotizar con SURA.",
    );
  }

  const suraDocumentType = mapDocumentTypeToSura(rawDocType);
  const [kycFirst, kycSecond] = splitNamePair(kyc?.firstName ?? "");
  const [kycLast1, kycLast2] = splitNamePair(kyc?.lastName ?? "");

  const primerNombre =
    sanitizeSuraNameToken(readStr(personal, "primerNombre") || kycFirst, 300) ??
    "";
  const segundoNombre = sanitizeSuraNameToken(
    readStr(personal, "segundoNombre") || kycSecond,
    40,
  );
  const primerApellido =
    sanitizeSuraNameToken(
      readStr(personal, "primerApellido") || kycLast1,
      40,
    ) ?? "";
  const segundoApellido = sanitizeSuraNameToken(
    readStr(personal, "segundoApellido") || kycLast2,
    40,
  );

  if (!primerNombre || (suraDocumentType !== "A" && !primerApellido)) {
    throw new BadRequestException(
      "Completa tu primer nombre y primer apellido en tu Perfil antes de cotizar con SURA.",
    );
  }

  const phoneDigits = normalizeSuraPhoneDigits(
    user.phone || readStr(contacto, "celular") || readStr(contacto, "telefono"),
  );
  if (phoneDigits.length < 7) {
    throw new BadRequestException(
      "Debes tener un número celular válido registrado en tu Perfil para cotizar con SURA.",
    );
  }

  const birthDate = formatSuraLocalDateTime(
    kyc?.dateOfBirth || readStr(personal, "fechaNacimiento"),
  );
  const docExpeditionDate = formatSuraLocalDateTime(
    readStr(personal, "fechaExpedicionDocumento") ||
      readStr(personal, "expeditionDate"),
  );

  const cityName =
    readStr(contacto, "ciudad") || readStr(contacto, "municipio");
  const deptName = readStr(contacto, "departamento");
  const matchedCity = findDaneCityByName(cityName, deptName);

  return {
    suraDocumentType,
    bskDocumentType: rawDocType.toUpperCase(),
    documentNumber: cleanDocNum,
    primerNombre,
    segundoNombre,
    primerApellido,
    segundoApellido,
    fechaNacimiento: birthDate,
    fechaExpedicionDocumento: docExpeditionDate,
    celular: phoneDigits,
    correoElectronico: user.email.trim().toLowerCase(),
    defaultAddress: readStr(contacto, "direccion") || undefined,
    defaultCityCode: matchedCity?.daneCode ?? "11001000",
    defaultDepartmentCode: matchedCity?.departmentCode ?? "CO11",
  };
}

export function buildSuraQuoteContact(
  identity: ExtractedUserInsuranceIdentity,
): SuraContactPayload {
  const payload: SuraContactPayload = {
    tipoIdentificacion: identity.suraDocumentType,
    numeroIdentificacion: identity.documentNumber,
    primerNombre: identity.primerNombre,
    celular: identity.celular,
    correoElectronico: identity.correoElectronico,
  };
  if (identity.segundoNombre) payload.segundoNombre = identity.segundoNombre;
  if (identity.primerApellido) payload.primerApellido = identity.primerApellido;
  if (identity.segundoApellido) {
    payload.segundoApellido = identity.segundoApellido;
  }
  if (identity.fechaNacimiento) {
    payload.fechaNacimiento = identity.fechaNacimiento;
  }
  return payload;
}
