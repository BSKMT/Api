import {
  BadRequestException,
  HttpException,
  HttpStatus,
  ServiceUnavailableException,
} from "@nestjs/common";
import { encryptSensitiveField } from "../common/crypto/field-encryption.helper";
import type { UserDocument } from "../users/schemas/user.schema";
import { findDaneCityByCode } from "./sura-dane-catalog";
import {
  formatSuraLocalDateTime,
  mapDocumentTypeToSura,
} from "./sura-mappers.helper";
import {
  buildSuraQuoteContact,
  extractVerifiedUserInsuranceIdentity,
} from "./sura-user-context.helper";
import type { CreateSuraQuoteDto } from "./dto/create-sura-quote.dto";
import type { SearchSuraQuotationDto } from "./dto/sura-ops.dto";
import type {
  NormalizedSuraPlan,
  SuraEnvironment,
  SuraModality,
  SuraProducerPayload,
  SuraQuotePolicyPayload,
  SuraQuoteRequestPayload,
  SuraSearchQuotationPayload,
} from "./sura.types";

export interface PrefillMotorcycleSource {
  _id: unknown;
  plate?: string | null;
  brand?: string | null;
  modelLine?: string | null;
  year?: number | null;
  displacementCc?: number | null;
  fasecoldaCode?: string | null;
  fasecoldaValue?: number | null;
  chassisNumber?: string | null;
  engineNumber?: string | null;
  vinOrEngineNumber?: string | null;
  isRuntVerified?: boolean;
  allRiskInsurer?: string | null;
  allRiskPolicyNumber?: string | null;
  allRiskExpiryDate?: Date | null;
}

export function buildMemberPrefillResponse(
  user: UserDocument,
  motorcycles: PrefillMotorcycleSource[],
  publicStatus: Record<string, unknown>,
): Record<string, unknown> {
  let insuredPrefill: Record<string, unknown> | null = null;
  let prefillWarning: string | null = null;
  try {
    const identity = extractVerifiedUserInsuranceIdentity(user);
    insuredPrefill = {
      bskDocumentType: identity.bskDocumentType,
      suraDocumentType: identity.suraDocumentType,
      documentNumber: identity.documentNumber,
      primerNombre: identity.primerNombre,
      segundoNombre: identity.segundoNombre ?? null,
      primerApellido: identity.primerApellido,
      segundoApellido: identity.segundoApellido ?? null,
      fechaNacimiento: identity.fechaNacimiento ?? null,
      fechaExpedicionDocumento: identity.fechaExpedicionDocumento ?? null,
      celular: identity.celular,
      correoElectronico: identity.correoElectronico,
      defaultAddress: identity.defaultAddress ?? null,
      defaultCityCode: identity.defaultCityCode,
      defaultDepartmentCode: identity.defaultDepartmentCode,
    };
  } catch (err: unknown) {
    prefillWarning =
      err instanceof Error
        ? err.message
        : "Completa los datos de tu perfil para cotizar.";
  }

  return {
    status: publicStatus,
    insured: insuredPrefill,
    prefillWarning,
    motorcycles: motorcycles.map((m) => ({
      id: String(m._id),
      plate: m.plate,
      brand: m.brand,
      modelLine: m.modelLine,
      year: m.year,
      displacementCc: m.displacementCc,
      fasecoldaCode: m.fasecoldaCode ?? null,
      fasecoldaValue: m.fasecoldaValue ?? null,
      chassisNumber: m.chassisNumber ?? null,
      engineNumber: m.engineNumber ?? null,
      vinOrEngineNumber: m.vinOrEngineNumber ?? null,
      isRuntVerified: Boolean(m.isRuntVerified),
      allRiskInsurer: m.allRiskInsurer ?? null,
      allRiskPolicyNumber: m.allRiskPolicyNumber ?? null,
      allRiskExpiryDate: m.allRiskExpiryDate ?? null,
    })),
  };
}

export function buildSuraQuotePayload(params: {
  dto: CreateSuraQuoteDto;
  vehicleInput: {
    plate: string | null;
    fasecoldaCode: string | null;
    modelYear: number | null;
  };
  suraContact: ReturnType<typeof buildSuraQuoteContact>;
  producer: SuraQuoteRequestPayload["asesor"];
  policyNumber: string | null;
}): SuraQuoteRequestPayload {
  const { dto, vehicleInput, suraContact, producer, policyNumber } = params;
  let policyPayload: SuraQuotePolicyPayload | null = null;
  if (policyNumber || dto.policyStartDate) {
    policyPayload = {
      ...(policyNumber ? { numeroPoliza: policyNumber } : {}),
      ...(dto.policyStartDate
        ? {
            fechaInicioVigencia: formatSuraLocalDateTime(dto.policyStartDate),
          }
        : {}),
    };
  }

  return {
    vehiculo: {
      placa: vehicleInput.plate,
      ...(vehicleInput.fasecoldaCode
        ? { cdFasecolda: vehicleInput.fasecoldaCode }
        : {}),
      ...(vehicleInput.modelYear
        ? { modelo: String(vehicleInput.modelYear) }
        : {}),
      cdCiudadCirculacion: dto.circulationCityCode.trim(),
      esCeroKm: Boolean(dto.isZeroKm),
      esBlindado: Boolean(dto.isArmored),
      tieneThermoKing: Boolean(dto.hasThermoKing),
      tieneGasVehicular: Boolean(dto.hasVehicularGas),
      valorAccesorios: Number(dto.accessoriesValue ?? 0),
      valorAccesoriosEspeciales: Number(dto.specialAccessoriesValue ?? 0),
    },
    asegurado: suraContact,
    asesor: producer,
    poliza: policyPayload,
  };
}

export function resolveQuoteResultStatus(
  successCount: number,
  totalPlans: number,
): "quoted" | "partially_quoted" | "business_error" {
  if (successCount === 0) return "business_error";
  if (successCount === totalPlans) return "quoted";
  return "partially_quoted";
}

export function buildSuraQuoteDocumentInput(params: {
  userId: string;
  dto: CreateSuraQuoteDto;
  vehicleInput: {
    motorcycleId: string | null;
    plate: string | null;
    fasecoldaCode: string | null;
    modelYear: number | null;
  };
  modality: SuraModality;
  environment: SuraEnvironment;
  quoteValidityDays: number;
  suraContact: ReturnType<typeof buildSuraQuoteContact>;
  plans: NormalizedSuraPlan[];
  upstreamRequestId: string | null;
}): Record<string, unknown> {
  const {
    userId,
    dto,
    vehicleInput,
    modality,
    environment,
    quoteValidityDays,
    suraContact,
    plans,
    upstreamRequestId,
  } = params;
  const successCount = plans.filter((p) => p.isSuccess).length;
  const firstSuccess = plans.find((p) => p.isSuccess);
  const status = resolveQuoteResultStatus(successCount, plans.length);
  const city = findDaneCityByCode(dto.circulationCityCode);
  const expiresAt = new Date(
    Date.now() + quoteValidityDays * 24 * 60 * 60 * 1000,
  );

  return {
    userId,
    motorcycleId: vehicleInput.motorcycleId,
    modality,
    environment,
    status,
    suraRequestId: firstSuccess?.requestId ?? upstreamRequestId ?? null,
    vehicleSnapshot: {
      plate: vehicleInput.plate,
      fasecoldaCode: vehicleInput.fasecoldaCode,
      modelYear: vehicleInput.modelYear ? String(vehicleInput.modelYear) : null,
      circulationCityCode: dto.circulationCityCode.trim(),
      circulationCityName: city
        ? `${city.cityName}, ${city.departmentName}`
        : null,
      isZeroKm: Boolean(dto.isZeroKm),
      isArmored: Boolean(dto.isArmored),
      hasThermoKing: Boolean(dto.hasThermoKing),
      hasVehicularGas: Boolean(dto.hasVehicularGas),
      accessoriesValue: Number(dto.accessoriesValue ?? 0),
      specialAccessoriesValue: Number(dto.specialAccessoriesValue ?? 0),
      brand: firstSuccess?.vehicleBrand ?? null,
      line: firstSuccess?.vehicleLine ?? null,
      vehicleClass: firstSuccess?.vehicleClass ?? null,
      insuredValue: firstSuccess?.insuredValue ?? null,
    },
    insuredPiiEncrypted: encryptSensitiveField(suraContact) ?? null,
    plans,
    businessMessages: plans
      .filter((p) => !p.isSuccess)
      .flatMap((p) => p.messages),
    expiresAt,
  };
}

export function buildSearchQuotationPayload(
  dto: SearchSuraQuotationDto,
  producer: SuraProducerPayload,
): SuraSearchQuotationPayload {
  const payload: SuraSearchQuotationPayload = {};
  if (dto.idCotizacion?.trim()) payload.idCotizacion = dto.idCotizacion.trim();
  if (dto.idSolicitud?.trim()) payload.idSolicitud = dto.idSolicitud.trim();
  if (dto.plate?.trim()) {
    payload.vehiculo = { placa: dto.plate.trim().toUpperCase() };
  }
  if (dto.documentType?.trim() && dto.documentNumber?.trim()) {
    payload.asegurado = {
      tipoIdentificacion: mapDocumentTypeToSura(dto.documentType),
      numeroIdentificacion: dto.documentNumber.trim().toUpperCase(),
    };
  }
  if (Object.keys(payload).length === 0) {
    payload.asesor = { cdAsesor: producer.cdAsesor };
  }
  return payload;
}

export function mapQuoteUpstreamFailureException(upstream: {
  kind: string;
  message: string;
}): HttpException {
  if (upstream.kind === "business_error") {
    return new BadRequestException(upstream.message);
  }
  if (upstream.kind === "rate_limited") {
    return new HttpException(upstream.message, HttpStatus.TOO_MANY_REQUESTS);
  }
  return new ServiceUnavailableException(upstream.message);
}
