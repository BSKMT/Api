import type { ExecutionContext } from "@nestjs/common";
import type { ConfigService } from "@nestjs/config";
import type { EnvironmentConfig } from "../config/config.interface";
import type { SuraQuotePlanNode } from "./sura.types";

export const VALID_SURA_ADDRESS = {
  detalleDireccion: "CR 74 53 70",
  departamento: "CO05",
  ciudad: "05001000",
};

export function makeSuraConfigService(
  overrides: Record<string, unknown> = {},
): ConfigService<EnvironmentConfig> {
  const values: Record<string, unknown> = {
    SURA_ENABLED: true,
    SURA_ENV: "lab",
    SURA_QUOTE_API_URL: "https://api.labsura.com/apicotizacionmovilidad/v1",
    SURA_ISSUE_API_URL: "https://api.labsura.com/apiexpedicionmovilidad/v1",
    SURA_API_KEY: "test-sura-key-123",
    SURA_ISSUE_API_KEY: "",
    SURA_TIMEOUT_MS: 5000,
    ...overrides,
  };
  return {
    get: (key: string) => values[key],
  } as unknown as ConfigService<EnvironmentConfig>;
}

export function makeGestionExecutionContext(
  user: Record<string, unknown>,
  url = "/api/gestion/insurance/issuances",
): ExecutionContext {
  return {
    getHandler: () => ({}),
    getClass: () => ({}),
    switchToHttp: () => ({
      getRequest: () => ({
        method: "GET",
        originalUrl: url,
        url,
        user,
      }),
    }),
  } as unknown as ExecutionContext;
}

export const SAMPLE_MIXED_SURA_QUOTE_NODES: SuraQuotePlanNode[] = [
  {
    plan: { codigoPlan: "2", nombrePlan: "Plan Autos Clásico" },
    codigoResultado: "ErrorDeNegocio",
    mensaje: "024-ERR-Antigüedad no permitida|028-ERR-Combustible no permitido",
  },
  {
    plan: {
      codigoPlan: "3",
      nombrePlan: "Plan Autos Global",
      codigoPolizaVentas: "PPAutos",
    },
    codigoResultado: "Exitoso",
    idSolicitud: "8430ee0b-0d3c-4103-966c-779accba976d",
    feInicioVigencia: "2026-12-21T00:00:00",
    feFinVigencia: "2027-12-21T00:00:00",
    vehiculo: {
      dsMarca: "YAMAHA",
      dsLinea: "MT-09",
      dsClase: "MOTOCICLETA",
      valorTotalAsegurado: 52_000_000,
    },
    tarifa: [
      {
        idCotizacion: "GpQ0kxBbQSGZ6UK7MdoGfQ",
        numeroCotizador: "04010154261110616513",
        formaDePago: {
          codiogoFormaPago: "paymentPlan:2",
          descripcion: "Anual Anticipado",
          esFinanciada: false,
          esFraccionada: false,
        },
        primaAnual: 1_800_000,
        totalImpuesto: 342_000,
        porImpuesto: 19,
        primaTotal: 2_142_000,
        primaFraccionada: 2_142_000,
        coberturasTarifadas: [
          {
            cdGrupoCoberturasResultadoTarifa: "PADanosAlCarroGrp",
            coberturasResultadoTarifa: [
              {
                cdCoberturaResultadoTarifa: "PADanosCov",
                gruposOpcionesResultadoTarifa: [
                  {
                    dsGrupoOpcionesResultadoTarifa: "Pérdida Total",
                    dsOpcionTarifada: "0%",
                    valor: 430_000,
                  },
                ],
              },
            ],
          },
        ],
      },
    ],
  },
];
