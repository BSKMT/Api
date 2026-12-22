export type SuraModality = "individual" | "convenio" | "colectiva";
export type SuraEnvironment = "lab" | "production";

export type SuraIssuanceStatus =
  | "issuing"
  | "submitted"
  | "in_evaluation"
  | "impediments"
  | "issued"
  | "rejected"
  | "expired"
  | "error";

export type SuraQuoteStatus =
  "quoted" | "partially_quoted" | "business_error" | "expired" | "issued";

export type SuraBeneficiaryType =
  "OnerosoFinanciero" | "OnerosoLeasing" | "Nomina";

export interface SuraAddressPayload {
  detalleDireccion: string;
  departamento: string;
  ciudad: string;
}

export interface SuraContactPayload {
  tipoIdentificacion: string;
  numeroIdentificacion: string;
  primerNombre: string;
  segundoNombre?: string;
  primerApellido?: string;
  segundoApellido?: string;
  fechaNacimiento?: string;
  celular: string;
  correoElectronico?: string;
}

export interface SuraProducerPayload {
  cdAsesor: string;
  cdOficina: string;
  cdOrganizacion?: string | null;
  cdCanal?: string | null;
  dni?: string | null;
}

export interface SuraVehicleQuotePayload {
  placa?: string | null;
  cdFasecolda?: string;
  modelo?: string;
  cdCiudadCirculacion: string;
  esCeroKm?: boolean;
  esBlindado?: boolean;
  tieneThermoKing?: boolean;
  tieneGasVehicular?: boolean;
  valorAccesorios?: number;
  valorAccesoriosEspeciales?: number;
}

export interface SuraQuotePolicyPayload {
  numeroPoliza?: string | null;
  fechaInicioVigencia?: string | null;
}

export interface SuraQuoteRequestPayload {
  vehiculo: SuraVehicleQuotePayload;
  asegurado: SuraContactPayload;
  asesor: SuraProducerPayload;
  poliza?: SuraQuotePolicyPayload | null;
}

export interface SuraPaymentMethodResponse {
  id?: string;
  codiogoFormaPago?: string;
  esFinanciada?: boolean;
  descripcion?: string;
  numeroCuotas?: number;
  esFraccionada?: boolean;
}

export interface SuraRateOptionGroupResponse {
  cdOpcionTarifada?: string;
  idOpcionTarifada?: string;
  dsGrupoOpcionesResultadoTarifa?: string;
  cdGrupoOpcionesResultadoTarifa?: string;
  dsOpcionTarifada?: string;
  valor?: number;
}

export interface SuraRateCoverageResponse {
  cdCoberturaResultadoTarifa?: string;
  gruposOpcionesResultadoTarifa?: SuraRateOptionGroupResponse[];
}

export interface SuraRateCoverageGroupResponse {
  cdGrupoCoberturasResultadoTarifa?: string;
  coberturasResultadoTarifa?: SuraRateCoverageResponse[];
}

export interface SuraRateResponse {
  idCotizacion?: string;
  numeroCotizador?: string;
  formaDePago?: SuraPaymentMethodResponse;
  primaAnual?: number;
  totalImpuesto?: number;
  porImpuesto?: number;
  primaTotal?: number;
  primaFraccionada?: number;
  coberturasTarifadas?: SuraRateCoverageGroupResponse[];
}

export interface SuraPlanResponse {
  codigoPlan?: string;
  nombrePlan?: string;
  codigoOrganizacionVentas?: string;
  codigoCanalVentas?: string;
  codigoPolizaVentas?: string;
}

export interface SuraVehicleInfoResponse {
  placa?: string;
  cdFasecolda?: string;
  modelo?: string;
  cdCiudadCirculacion?: string;
  dsMarca?: string;
  dsLinea?: string;
  dsLineaEspecifica?: string;
  descripcionLineaCompleto?: string;
  dsClase?: string;
  valorAsegurado?: number;
  valorTotalAsegurado?: number;
  motor?: string;
  chasis?: string;
  vin?: string;
  inspeccionValida?: boolean;
}

export interface SuraQuotePlanNode {
  plan?: SuraPlanResponse;
  fecha?: string;
  codigoResultado?: string;
  error?: string;
  mensaje?: string;
  idSolicitud?: string;
  fechaTarifa?: string;
  feInicioVigencia?: string;
  feFinVigencia?: string;
  fechaCotizacion?: string;
  vehiculo?: SuraVehicleInfoResponse;
  tarifa?: SuraRateResponse[];
}

export interface SuraBasePartyPayload {
  tipoIdentificacion: string;
  numeroIdentificacion: string;
  celular: string;
  correoElectronico: string;
  direccion: SuraAddressPayload;
  primerNombre?: string;
  segundoNombre?: string;
  primerApellido?: string;
  segundoApellido?: string;
  fechaNacimiento?: string;
  fechaExpedicionDocumento?: string;
  codigoNacionalidad?: string;
  nombre?: string;
  nombreComercial?: string;
  paisConstitucion?: string;
}

export interface SuraPolicyHolderPayload extends SuraBasePartyPayload {
  esTomadorPrincipal: boolean;
}

export interface SuraBeneficiaryPayload extends SuraBasePartyPayload {
  tipoBeneficiario: SuraBeneficiaryType;
  numeroContrato?: string;
}

export interface SuraIssueRequestPayload {
  numeroCotizacion: string;
  infoVehiculo: {
    placa: string;
    chasis: string;
    motor: string;
    tieneRemolque?: boolean;
    transportaCombustible?: boolean;
  };
  tomadores: SuraPolicyHolderPayload[];
  asegurados: SuraBasePartyPayload[];
  beneficiarios?: SuraBeneficiaryPayload[];
}

export interface SuraProcessResultResponse {
  fecha?: string;
  codigoResultado?: string;
  error?: string;
  mensaje?: string;
}

export interface SuraIssuanceStatusResponse extends SuraProcessResultResponse {
  estado?: string;
  numeroJob?: string;
  numeroPoliza?: string;
  impedimentos?: Array<{ descripcion?: string }>;
}

export interface SuraSearchQuotationPayload {
  idCotizacion?: string;
  idSolicitud?: string;
  vehiculo?: { placa: string };
  asegurado?: { tipoIdentificacion: string; numeroIdentificacion: string };
  asesor?: { cdAsesor: string };
}

export interface NormalizedCoverageItem {
  groupCode: string;
  coverageCode: string;
  optionName: string;
  optionValueLabel: string;
  amount: number;
}

export interface NormalizedSuraTariff {
  idCotizacion: string;
  numeroCotizador: string | null;
  paymentCode: string | null;
  paymentDescription: string;
  isFinanced: boolean;
  isFractioned: boolean;
  installments: number | null;
  annualPremium: number;
  taxAmount: number;
  taxRate: number;
  totalPremium: number;
  fractionedPremium: number;
  coverages: NormalizedCoverageItem[];
}

export interface NormalizedSuraPlan {
  planCode: string;
  planName: string;
  salesPolicyCode: string | null;
  resultCode: string;
  isSuccess: boolean;
  messages: string[];
  requestId: string | null;
  effectiveStart: string | null;
  effectiveEnd: string | null;
  insuredValue: number | null;
  vehicleBrand: string | null;
  vehicleLine: string | null;
  vehicleClass: string | null;
  inspectionValid: boolean | null;
  tariffs: NormalizedSuraTariff[];
}
