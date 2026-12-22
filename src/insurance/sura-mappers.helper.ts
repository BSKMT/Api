import { BadRequestException } from "@nestjs/common";
import { normalizeRuntDocumentType } from "../verifik/verifik-runt.helpers";
import type {
  NormalizedCoverageItem,
  NormalizedSuraPlan,
  NormalizedSuraTariff,
  SuraBasePartyPayload,
  SuraBeneficiaryPayload,
  SuraIssuanceStatus,
  SuraPolicyHolderPayload,
  SuraQuotePlanNode,
  SuraRateCoverageGroupResponse,
  SuraRateResponse,
} from "./sura.types";
import type {
  SuraBeneficiaryDto,
  SuraPartyBaseDto,
  SuraPolicyHolderDto,
} from "./dto/create-sura-issuance.dto";

const BSK_TO_SURA_DOC_TYPE: Record<string, string> = {
  CC: "C",
  C: "C",
  CE: "E",
  E: "E",
  PA: "P",
  P: "P",
  NIT: "A",
  A: "A",
  TI: "T",
  T: "T",
};

export function mapDocumentTypeToSura(rawType?: string | null): string {
  const clean = (rawType ?? "").trim().toUpperCase();
  if (BSK_TO_SURA_DOC_TYPE[clean]) {
    return BSK_TO_SURA_DOC_TYPE[clean];
  }
  const normalized = normalizeRuntDocumentType(rawType);
  const mapped = BSK_TO_SURA_DOC_TYPE[normalized];
  if (!mapped) {
    throw new BadRequestException(
      `El tipo de documento "${normalized || "desconocido"}" aún no cuenta con homologación habilitada para cotización directa en SURA (soportados: CC, CE, PA, NIT, TI).`,
    );
  }
  return mapped;
}

export function normalizeSuraPhoneDigits(rawPhone?: string | null): string {
  const digits = (rawPhone ?? "").replace(/\D/g, "");
  if (digits.length === 12 && digits.startsWith("57")) {
    return digits.slice(2);
  }
  return digits.slice(0, 30);
}

export function formatSuraLocalDateTime(
  raw?: string | Date | null,
): string | undefined {
  if (!raw) return undefined;
  if (raw instanceof Date) {
    if (Number.isNaN(raw.getTime())) return undefined;
    return `${raw.toISOString().slice(0, 10)}T00:00:00`;
  }
  const trimmed = raw.trim();
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(trimmed)) {
    return trimmed;
  }
  const dateOnly = /^(\d{4}-\d{2}-\d{2})/.exec(trimmed);
  if (dateOnly) {
    return `${dateOnly[1]}T00:00:00`;
  }
  const ddmmyyyy = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(trimmed);
  if (ddmmyyyy) {
    return `${ddmmyyyy[3]}-${ddmmyyyy[2]}-${ddmmyyyy[1]}T00:00:00`;
  }
  return undefined;
}

export function getColombiaCurrentYear(now = new Date()): number {
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Bogota",
    year: "numeric",
  });
  return Number(formatter.format(now));
}

export function splitPipeMessages(raw?: string | null): string[] {
  if (!raw || typeof raw !== "string") return [];
  return raw
    .split("|")
    .map((m) => m.trim())
    .filter(Boolean);
}

export function validateQuoteVehicleRules(input: {
  plate?: string | null;
  fasecoldaCode?: string | null;
  modelYear?: number | null;
  isZeroKm?: boolean;
  isArmored?: boolean;
  hasThermoKing?: boolean;
  hasVehicularGas?: boolean;
  specialAccessoriesValue?: number;
}): void {
  const hasPlate = Boolean(input.plate?.trim());
  const hasFasecolda = Boolean(input.fasecoldaCode?.trim() && input.modelYear);

  if (!hasPlate && !hasFasecolda) {
    throw new BadRequestException(
      "Debes indicar la placa del vehículo o, si aún no tiene placa, el código Fasecolda y el año modelo.",
    );
  }

  if (input.isZeroKm && input.modelYear) {
    const currentYear = getColombiaCurrentYear();
    const diff = currentYear - input.modelYear;
    if (diff < -1 || diff > 0) {
      throw new BadRequestException(
        `Para vehículos 0 km SURA exige que el año modelo sea ${currentYear} o ${currentYear + 1}.`,
      );
    }
  }

  const requiresSpecialAccessories =
    Boolean(input.isArmored) ||
    Boolean(input.hasThermoKing) ||
    Boolean(input.hasVehicularGas);
  if (
    requiresSpecialAccessories &&
    Number(input.specialAccessoriesValue ?? 0) <= 0
  ) {
    throw new BadRequestException(
      "Si el vehículo es blindado, tiene ThermoKing o gas vehicular, debes informar un valor de accesorios especiales mayor a 0.",
    );
  }
}

export function sanitizeSuraNameToken(
  raw?: string | null,
  maxLen = 40,
): string | undefined {
  const cleaned = (raw ?? "").trim().replace(/\s+/g, " ").slice(0, maxLen);
  return cleaned || undefined;
}

function mapLegalEntityParty(
  dto: SuraPartyBaseDto,
  base: SuraBasePartyPayload,
  requireHolderFields: boolean,
): SuraBasePartyPayload {
  if (!dto.nombre?.trim() || !dto.nombreComercial?.trim()) {
    throw new BadRequestException(
      "Para persona jurídica (NIT / tipo A) SURA exige razón social (nombre) y nombre comercial.",
    );
  }
  base.nombre = dto.nombre.trim().slice(0, 300);
  base.nombreComercial = dto.nombreComercial.trim().slice(0, 300);
  const country = dto.paisConstitucion?.trim();
  if (requireHolderFields && !country) {
    throw new BadRequestException(
      "Para tomador persona jurídica SURA exige código de país de constitución (ej. CO).",
    );
  }
  if (country) {
    base.paisConstitucion = country.toUpperCase();
  }
  return base;
}

function mapNaturalPersonParty(
  dto: SuraPartyBaseDto,
  base: SuraBasePartyPayload,
  requireHolderFields: boolean,
): SuraBasePartyPayload {
  const birthDate = formatSuraLocalDateTime(dto.fechaNacimiento);
  if (!dto.primerNombre?.trim() || !dto.primerApellido?.trim() || !birthDate) {
    throw new BadRequestException(
      "Para persona natural SURA exige primerNombre, primerApellido y fechaNacimiento.",
    );
  }
  base.primerNombre = sanitizeSuraNameToken(dto.primerNombre, 300);
  base.segundoNombre = sanitizeSuraNameToken(dto.segundoNombre, 40);
  base.primerApellido = sanitizeSuraNameToken(dto.primerApellido, 40);
  base.segundoApellido = sanitizeSuraNameToken(dto.segundoApellido, 40);
  base.fechaNacimiento = birthDate;

  const expedition = formatSuraLocalDateTime(dto.fechaExpedicionDocumento);
  const nationality = dto.codigoNacionalidad?.trim();
  if (requireHolderFields && !expedition) {
    throw new BadRequestException(
      "Para tomador persona natural SURA exige la fecha de expedición del documento.",
    );
  }
  if (requireHolderFields && !nationality) {
    throw new BadRequestException(
      "Para tomador persona natural SURA exige el código de nacionalidad (ej. CO).",
    );
  }
  if (expedition) base.fechaExpedicionDocumento = expedition;
  if (nationality) base.codigoNacionalidad = nationality.toUpperCase();
  return base;
}

export function mapPartyDtoToSuraBase(
  dto: SuraPartyBaseDto,
  requireHolderFields = false,
): SuraBasePartyPayload {
  const suraDocType = mapDocumentTypeToSura(dto.tipoIdentificacion);
  const phoneDigits = normalizeSuraPhoneDigits(dto.celular);
  if (phoneDigits.length < 7) {
    throw new BadRequestException(
      "El número celular debe contener al menos 7 dígitos numéricos.",
    );
  }

  const base: SuraBasePartyPayload = {
    tipoIdentificacion: suraDocType,
    numeroIdentificacion: dto.numeroIdentificacion.trim().toUpperCase(),
    celular: phoneDigits,
    correoElectronico: dto.correoElectronico.trim().toLowerCase(),
    direccion: {
      detalleDireccion: dto.direccion.detalleDireccion.trim(),
      departamento: dto.direccion.departamento.trim().toUpperCase(),
      ciudad: dto.direccion.ciudad.trim(),
    },
  };

  if (suraDocType === "A") {
    return mapLegalEntityParty(dto, base, requireHolderFields);
  }
  return mapNaturalPersonParty(dto, base, requireHolderFields);
}

export function validateAndMapHolders(
  dtos: SuraPolicyHolderDto[],
): SuraPolicyHolderPayload[] {
  if (!dtos.length || dtos.length > 2) {
    throw new BadRequestException(
      "SURA exige entre 1 y 2 tomadores para expedir la póliza.",
    );
  }
  const primaryCount = dtos.filter((t) => t.esTomadorPrincipal).length;
  if (primaryCount !== 1) {
    throw new BadRequestException(
      "Debe existir exactamente un tomador principal (esTomadorPrincipal: true).",
    );
  }
  return dtos.map((dto) => ({
    ...mapPartyDtoToSuraBase(dto, true),
    esTomadorPrincipal: dto.esTomadorPrincipal,
  }));
}

export function validateAndMapBeneficiaries(
  dtos?: SuraBeneficiaryDto[],
): SuraBeneficiaryPayload[] | undefined {
  if (!dtos || dtos.length === 0) return undefined;
  if (dtos.length > 2) {
    throw new BadRequestException("SURA permite máximo 2 beneficiarios.");
  }
  const types = new Set(dtos.map((b) => b.tipoBeneficiario));
  if (types.has("OnerosoFinanciero") && types.has("OnerosoLeasing")) {
    throw new BadRequestException(
      "Los beneficiarios OnerosoFinanciero y OnerosoLeasing son mutuamente excluyentes en SURA.",
    );
  }
  if (dtos.length === 2 && !types.has("Nomina")) {
    throw new BadRequestException(
      "Cuando se registran 2 beneficiarios, uno debe ser Nomina y el otro OnerosoFinanciero u OnerosoLeasing.",
    );
  }
  return dtos.map((dto) => {
    const mapped: SuraBeneficiaryPayload = {
      ...mapPartyDtoToSuraBase(dto, false),
      tipoBeneficiario: dto.tipoBeneficiario,
    };
    if (dto.numeroContrato?.trim()) {
      mapped.numeroContrato = dto.numeroContrato.trim().slice(0, 20);
    }
    return mapped;
  });
}

function normalizeCoverages(
  groups?: SuraRateCoverageGroupResponse[],
): NormalizedCoverageItem[] {
  if (!Array.isArray(groups)) return [];
  const items: NormalizedCoverageItem[] = [];
  for (const grp of groups) {
    const groupCode = grp.cdGrupoCoberturasResultadoTarifa ?? "";
    for (const cov of grp.coberturasResultadoTarifa ?? []) {
      const coverageCode = cov.cdCoberturaResultadoTarifa ?? "";
      for (const opt of cov.gruposOpcionesResultadoTarifa ?? []) {
        items.push({
          groupCode,
          coverageCode,
          optionName:
            opt.dsGrupoOpcionesResultadoTarifa ??
            opt.cdGrupoOpcionesResultadoTarifa ??
            "",
          optionValueLabel: opt.dsOpcionTarifada ?? opt.cdOpcionTarifada ?? "",
          amount:
            typeof opt.valor === "number" && Number.isFinite(opt.valor)
              ? opt.valor
              : 0,
        });
      }
    }
  }
  return items;
}

function normalizeTariff(raw: SuraRateResponse): NormalizedSuraTariff | null {
  const idCotizacion = raw.idCotizacion?.trim();
  if (!idCotizacion) return null;
  return {
    idCotizacion,
    numeroCotizador: raw.numeroCotizador?.trim() || null,
    paymentCode: raw.formaDePago?.codiogoFormaPago?.trim() || null,
    paymentDescription:
      raw.formaDePago?.descripcion?.trim() || "Forma de pago SURA",
    isFinanced: Boolean(raw.formaDePago?.esFinanciada),
    isFractioned: Boolean(raw.formaDePago?.esFraccionada),
    installments:
      typeof raw.formaDePago?.numeroCuotas === "number"
        ? raw.formaDePago.numeroCuotas
        : null,
    annualPremium: Number(raw.primaAnual ?? 0),
    taxAmount: Number(raw.totalImpuesto ?? 0),
    taxRate: Number(raw.porImpuesto ?? 0),
    totalPremium: Number(raw.primaTotal ?? 0),
    fractionedPremium: Number(raw.primaFraccionada ?? raw.primaTotal ?? 0),
    coverages: normalizeCoverages(raw.coberturasTarifadas),
  };
}

function resolveInsuredValue(
  vehiculo?: SuraQuotePlanNode["vehiculo"],
): number | null {
  if (typeof vehiculo?.valorTotalAsegurado === "number") {
    return vehiculo.valorTotalAsegurado;
  }
  if (typeof vehiculo?.valorAsegurado === "number") {
    return vehiculo.valorAsegurado;
  }
  return null;
}

export function normalizeSuraQuoteNodes(
  rawNodes: SuraQuotePlanNode[],
): NormalizedSuraPlan[] {
  return rawNodes.map((node) => {
    const resultCode = (node.codigoResultado ?? "").trim();
    const tariffs = Array.isArray(node.tarifa)
      ? node.tarifa
          .map(normalizeTariff)
          .filter((t): t is NormalizedSuraTariff => t !== null)
      : [];
    const isSuccess =
      resultCode.toLowerCase() === "exitoso" && tariffs.length > 0;
    return {
      planCode: node.plan?.codigoPlan?.trim() || "UNKNOWN",
      planName: node.plan?.nombrePlan?.trim() || "Plan Movilidad SURA",
      salesPolicyCode: node.plan?.codigoPolizaVentas?.trim() || null,
      resultCode: resultCode || (isSuccess ? "Exitoso" : "ErrorDeNegocio"),
      isSuccess,
      messages: splitPipeMessages(node.mensaje),
      requestId: node.idSolicitud?.trim() || null,
      effectiveStart: node.feInicioVigencia?.trim() || null,
      effectiveEnd: node.feFinVigencia?.trim() || null,
      insuredValue: resolveInsuredValue(node.vehiculo),
      vehicleBrand: node.vehiculo?.dsMarca?.trim() || null,
      vehicleLine:
        node.vehiculo?.descripcionLineaCompleto?.trim() ||
        node.vehiculo?.dsLinea?.trim() ||
        null,
      vehicleClass: node.vehiculo?.dsClase?.trim() || null,
      inspectionValid:
        typeof node.vehiculo?.inspeccionValida === "boolean"
          ? node.vehiculo.inspeccionValida
          : null,
      tariffs,
    };
  });
}

export function mapSuraEstadoToInternalStatus(
  estado?: string | null,
  impedimentos?: string[],
): { status: SuraIssuanceStatus; isTerminal: boolean } {
  const norm = (estado ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim()
    .toLowerCase();

  if (
    norm.includes("expedid") ||
    norm.includes("emitid") ||
    norm.includes("vigente")
  ) {
    return { status: "issued", isTerminal: true };
  }
  if (
    norm.includes("rechaz") ||
    norm.includes("declin") ||
    norm.includes("anulad") ||
    norm.includes("cancel")
  ) {
    return { status: "rejected", isTerminal: true };
  }
  if (norm.includes("vencid") || norm.includes("expir")) {
    return { status: "expired", isTerminal: true };
  }
  if (impedimentos && impedimentos.length > 0) {
    return { status: "impediments", isTerminal: false };
  }
  if (
    norm.includes("evaluacion") ||
    norm.includes("proceso") ||
    norm.includes("pendiente")
  ) {
    return { status: "in_evaluation", isTerminal: false };
  }
  return { status: "in_evaluation", isTerminal: false };
}
