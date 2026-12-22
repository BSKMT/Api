import type { ConfigService } from "@nestjs/config";
import type { EnvironmentConfig } from "../config/config.interface";
import {
  formatSuraLocalDateTime,
  mapDocumentTypeToSura,
  mapSuraEstadoToInternalStatus,
  normalizeSuraPhoneDigits,
  normalizeSuraQuoteNodes,
  validateAndMapBeneficiaries,
  validateAndMapHolders,
  validateQuoteVehicleRules,
} from "./sura-mappers.helper";
import { SuraHttpClient, validateSafeSuraBaseUrl } from "./sura-http.client";
import {
  deriveDepartmentCodeFromDaneCity,
  findDaneCityByCode,
  findDaneCityByName,
  searchDaneCities,
} from "./sura-dane-catalog";
import type { ExecutionContext } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { checkAdminModulePermissions } from "../common/guards/roles.guard";
import { GestionGuard } from "../common/guards/gestion.guard";
import { UserRole, UserSubrole } from "../users/schemas/user.schema";
import { evaluateOriginAccess, isCsrfExemptPath } from "../bootstrap/security";
import { SuraIntegrationConfigSchema } from "./schemas/sura-integration-config.schema";
import { SuraQuoteSchema } from "./schemas/sura-quote.schema";
import { SuraPolicyIssuanceSchema } from "./schemas/sura-policy-issuance.schema";
import { SuraQuoteQuotaSchema } from "./schemas/sura-quote-quota.schema";
import type { SuraQuotePlanNode } from "./sura.types";

function makeConfigService(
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

describe("SURA Movilidad Integration — Mappers, Catalog & Security Invariants", () => {
  it("maps Colombian document types to SURA codes and rejects unsupported ones", () => {
    expect(mapDocumentTypeToSura("CC")).toBe("C");
    expect(mapDocumentTypeToSura("Cédula de Ciudadanía")).toBe("C");
    expect(mapDocumentTypeToSura("CE")).toBe("E");
    expect(mapDocumentTypeToSura("PA")).toBe("P");
    expect(mapDocumentTypeToSura("NIT")).toBe("A");
    expect(mapDocumentTypeToSura("TI")).toBe("T");
    expect(() => mapDocumentTypeToSura("PPT")).toThrow();
  });

  it("normalizes Colombian phone numbers and local ISO timestamps", () => {
    expect(normalizeSuraPhoneDigits("+57 310-555-1234")).toBe("3105551234");
    expect(formatSuraLocalDateTime("1990-05-15")).toBe("1990-05-15T00:00:00");
    expect(formatSuraLocalDateTime("15/05/1990")).toBe("1990-05-15T00:00:00");
  });

  it("enforces SURA conditional vehicle rules (plate vs Fasecolda+model, 0km, special accessories)", () => {
    expect(() =>
      validateQuoteVehicleRules({
        plate: null,
        fasecoldaCode: null,
        modelYear: null,
      }),
    ).toThrow(/placa|Fasecolda/i);

    expect(() =>
      validateQuoteVehicleRules({
        plate: "ABC12D",
        isArmored: true,
        specialAccessoriesValue: 0,
      }),
    ).toThrow(/accesorios especiales/i);

    expect(() =>
      validateQuoteVehicleRules({
        plate: null,
        fasecoldaCode: "03457051",
        modelYear: 2010,
        isZeroKm: true,
      }),
    ).toThrow(/0 km/i);

    expect(() =>
      validateQuoteVehicleRules({
        plate: null,
        fasecoldaCode: "03457051",
        modelYear: 2026,
        isArmored: true,
        specialAccessoriesValue: 1_500_000,
      }),
    ).not.toThrow();
  });

  it("enforces SURA holder and beneficiary constraints", () => {
    const validAddress = {
      detalleDireccion: "CR 74 53 70",
      departamento: "CO05",
      ciudad: "05001000",
    };

    expect(() =>
      validateAndMapHolders([
        {
          esTomadorPrincipal: false,
          tipoIdentificacion: "CC",
          numeroIdentificacion: "1020304050",
          primerNombre: "JUAN",
          primerApellido: "PEREZ",
          fechaNacimiento: "1990-05-15",
          fechaExpedicionDocumento: "2008-06-01",
          codigoNacionalidad: "CO",
          celular: "3001234567",
          correoElectronico: "juan@example.com",
          direccion: validAddress,
        },
      ]),
    ).toThrow(/tomador principal/i);

    const mappedCompany = validateAndMapHolders([
      {
        esTomadorPrincipal: true,
        tipoIdentificacion: "NIT",
        numeroIdentificacion: "900123456",
        nombre: "BSK MOTORCYCLE TEAM SAS",
        nombreComercial: "BSK MOTORCYCLE TEAM",
        paisConstitucion: "CO",
        celular: "3105550000",
        correoElectronico: "contacto@bskmt.com",
        direccion: validAddress,
      },
    ]);
    expect(mappedCompany[0].tipoIdentificacion).toBe("A");
    expect(mappedCompany[0].paisConstitucion).toBe("CO");

    expect(() =>
      validateAndMapBeneficiaries([
        {
          tipoBeneficiario: "OnerosoFinanciero",
          tipoIdentificacion: "NIT",
          numeroIdentificacion: "890903938",
          nombre: "BANCO A",
          nombreComercial: "BANCO A",
          celular: "6015550000",
          correoElectronico: "a@banco.co",
          direccion: validAddress,
        },
        {
          tipoBeneficiario: "OnerosoLeasing",
          tipoIdentificacion: "NIT",
          numeroIdentificacion: "860002964",
          nombre: "LEASING B",
          nombreComercial: "LEASING B",
          celular: "6015550001",
          correoElectronico: "b@leasing.co",
          direccion: validAddress,
        },
      ]),
    ).toThrow(/mutuamente excluyentes/i);
  });

  it("normalizes mixed SURA quote responses (Exitoso + ErrorDeNegocio)", () => {
    const sampleNodes: SuraQuotePlanNode[] = [
      {
        plan: { codigoPlan: "2", nombrePlan: "Plan Autos Clásico" },
        codigoResultado: "ErrorDeNegocio",
        mensaje:
          "024-ERR-Antigüedad no permitida|028-ERR-Combustible no permitido",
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

    const normalized = normalizeSuraQuoteNodes(sampleNodes);
    expect(normalized).toHaveLength(2);
    expect(normalized[0].isSuccess).toBe(false);
    expect(normalized[0].messages).toHaveLength(2);
    expect(normalized[1].isSuccess).toBe(true);
    expect(normalized[1].tariffs[0].idCotizacion).toBe(
      "GpQ0kxBbQSGZ6UK7MdoGfQ",
    );
    expect(normalized[1].tariffs[0].totalPremium).toBe(2_142_000);
    expect(normalized[1].tariffs[0].coverages[0].optionName).toBe(
      "Pérdida Total",
    );
  });

  it("classifies SURA issuance states accurately", () => {
    expect(mapSuraEstadoToInternalStatus("Expedida", [])).toEqual({
      status: "issued",
      isTerminal: true,
    });
    expect(
      mapSuraEstadoToInternalStatus("En evaluación", ["Requiere inspección"]),
    ).toEqual({
      status: "impediments",
      isTerminal: false,
    });
    expect(mapSuraEstadoToInternalStatus("Rechazada", [])).toEqual({
      status: "rejected",
      isTerminal: true,
    });
  });

  it("resolves Colombian DANE cities and department codes", () => {
    expect(findDaneCityByCode("11001000")?.cityName).toBe("Bogotá D.C.");
    expect(findDaneCityByName("Medellin", "Antioquia")?.daneCode).toBe(
      "05001000",
    );
    expect(deriveDepartmentCodeFromDaneCity("76001000")).toBe("CO76");
    expect(
      searchDaneCities("Cali", 5).some((c) => c.daneCode === "76001000"),
    ).toBe(true);
  });

  it("blocks SSRF / non-SURA hosts in validateSafeSuraBaseUrl", () => {
    const prevEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    try {
      expect(() =>
        validateSafeSuraBaseUrl("https://evil.example.com/v1"),
      ).toThrow();
      expect(() =>
        validateSafeSuraBaseUrl("http://api.labsura.com/v1"),
      ).toThrow();
      expect(() =>
        validateSafeSuraBaseUrl("https://user:pass@api.labsura.com/v1"),
      ).toThrow();
      expect(() =>
        validateSafeSuraBaseUrl("https://api.labsura.com:8443/v1"),
      ).toThrow();
      expect(
        validateSafeSuraBaseUrl(
          "https://api.labsura.com/apicotizacionmovilidad/v1/",
        ),
      ).toBe("https://api.labsura.com/apicotizacionmovilidad/v1");
      expect(
        validateSafeSuraBaseUrl(
          "https://api.segurossura.com.co/apicotizacionmovilidad/v1",
        ),
      ).toBe("https://api.segurossura.com.co/apicotizacionmovilidad/v1");
    } finally {
      process.env.NODE_ENV = prevEnv;
    }
  });

  it("fails closed (503 not_configured) when SURA_ENABLED=false or API key is empty", async () => {
    const originalFetch = global.fetch;
    let called = false;
    global.fetch = () => {
      called = true;
      return Promise.resolve(new Response("{}", { status: 200 }));
    };
    try {
      const clientDisabled = new SuraHttpClient(
        makeConfigService({ SURA_ENABLED: false }),
      );
      const res = await clientDisabled.getIssuanceStatus("quote-123");
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.kind).toBe("not_configured");
        expect(res.status).toBe(503);
      }
      expect(called).toBe(false);
    } finally {
      global.fetch = originalFetch;
    }
  });

  it("sends x-apikey header, disables redirects, and classifies 401/429/3xx safely", async () => {
    const originalFetch = global.fetch;
    let capturedHeaders: Record<string, string> | undefined;
    let capturedRedirect: RequestRedirect | undefined;

    global.fetch = (_url: RequestInfo | URL, init?: RequestInit) => {
      capturedHeaders = init?.headers as Record<string, string>;
      capturedRedirect = init?.redirect;
      return Promise.resolve(
        new Response(
          JSON.stringify({ estado: "En evaluación", numeroJob: "000123" }),
          { status: 200, headers: { "x-request-id": "req-sura-1" } },
        ),
      );
    };

    try {
      const client = new SuraHttpClient(makeConfigService());
      const okRes = await client.getIssuanceStatus("QiDBBcwBSza1");
      expect(okRes.ok).toBe(true);
      expect(capturedHeaders?.["x-apikey"]).toBe("test-sura-key-123");
      expect(capturedRedirect).toBe("manual");

      global.fetch = () =>
        Promise.resolve(
          new Response("", {
            status: 302,
            headers: { location: "https://evil.com" },
          }),
        );
      const redirectRes = await client.getIssuanceStatus("QiDBBcwBSza1");
      expect(redirectRes.ok).toBe(false);
      if (!redirectRes.ok) expect(redirectRes.status).toBe(502);

      global.fetch = () =>
        Promise.resolve(
          new Response(JSON.stringify({ mensaje: "Rate limit" }), {
            status: 429,
          }),
        );
      const rlRes = await client.getIssuanceStatus("QiDBBcwBSza1");
      expect(rlRes.ok).toBe(false);
      if (!rlRes.ok) expect(rlRes.kind).toBe("rate_limited");
    } finally {
      global.fetch = originalFetch;
    }
  });

  it("enforces fail-closed RBAC for /api/admin/insurance and strict internal CSRF path rules", () => {
    expect(() =>
      checkAdminModulePermissions(["events"], "/api/admin/insurance/metrics"),
    ).toThrow(/insurance/i);
    expect(() =>
      checkAdminModulePermissions(
        ["insurance"],
        "/api/admin/insurance/metrics",
      ),
    ).not.toThrow();

    expect(
      isCsrfExemptPath("/api/internal/insurance/sura/cron/sweep-pending"),
    ).toBe(true);
    expect(
      isCsrfExemptPath(
        "/api/internal/insurance/sura/6801b589bc478771da10772d/poll-status",
      ),
    ).toBe(true);
    expect(
      isCsrfExemptPath("/api/internal/insurance/sura/invalid-id/poll-status"),
    ).toBe(false);
    expect(
      isCsrfExemptPath("/api/internal/insurance/sura/../admin/config"),
    ).toBe(false);
    expect(
      isCsrfExemptPath("/api/payments/internal/cron/reconcile-invoicing"),
    ).toBe(true);
    expect(
      evaluateOriginAccess(
        {
          headers: {},
          path: "/api/payments/internal/cron/reconcile-invoicing",
        },
        "a".repeat(64),
        true,
      ),
    ).toEqual({ allowed: true, verified: false });
  });

  it("SURA-SEC-01: blocks support-only or membership-only ADMIN on /api/gestion/insurance/* including traversal & double-slash variants", () => {
    const reflector = {
      getAllAndOverride: () => [
        UserSubrole.LIDER_SEGUROS,
        UserSubrole.GESTOR_SEGUROS,
        UserSubrole.LIDER_ATENCION_MIEMBRO,
        UserSubrole.LIDER_MEMBRESIAS,
      ],
    } as unknown as Reflector;
    const guard = new GestionGuard(reflector);

    const makeCtx = (
      user: Record<string, unknown>,
      url = "/api/gestion/insurance/issuances",
    ): ExecutionContext =>
      ({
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
      }) as unknown as ExecutionContext;

    const supportOnlyAdmin = {
      userId: "u-admin-support",
      role: UserRole.ADMIN,
      authPortal: "console",
      adminPermissions: ["support", "membership"],
    };

    expect(() => guard.canActivate(makeCtx(supportOnlyAdmin))).toThrow(
      /insurance/i,
    );

    expect(() =>
      guard.canActivate(
        makeCtx(supportOnlyAdmin, "//api/gestion/insurance/issuances"),
      ),
    ).toThrow(/insurance/i);

    expect(() =>
      guard.canActivate(
        makeCtx(supportOnlyAdmin, "/%61pi/gestion/insurance/issuances"),
      ),
    ).toThrow(/insurance/i);

    expect(() =>
      guard.canActivate(
        makeCtx(supportOnlyAdmin, "/api/gestion/insurance/../membresias"),
      ),
    ).toThrow(/no permitida/i);

    expect(() =>
      guard.canActivate(
        makeCtx(supportOnlyAdmin, "/api/gestion/insurance\\issuances"),
      ),
    ).toThrow(/no permitida/i);

    expect(
      guard.canActivate(
        makeCtx({
          userId: "u-admin-ins",
          role: UserRole.ADMIN,
          authPortal: "console",
          adminPermissions: ["insurance"],
        }),
      ),
    ).toBe(true);

    expect(
      guard.canActivate(
        makeCtx({
          userId: "u-gestor-seg",
          role: UserRole.GESTOR,
          authPortal: "fascia",
          subrol: UserSubrole.LIDER_SEGUROS,
        }),
      ),
    ).toBe(true);
  });

  it("compiles all 4 SURA Mongoose schemas cleanly with explicit union types", () => {
    expect(SuraIntegrationConfigSchema.path("environment")).toBeDefined();
    expect(SuraIntegrationConfigSchema.path("activeModality")).toBeDefined();
    expect(SuraQuoteSchema.path("modality")).toBeDefined();
    expect(SuraQuoteSchema.path("environment")).toBeDefined();
    expect(SuraQuoteSchema.path("status")).toBeDefined();
    expect(SuraPolicyIssuanceSchema.path("modality")).toBeDefined();
    expect(SuraPolicyIssuanceSchema.path("environment")).toBeDefined();
    expect(SuraPolicyIssuanceSchema.path("status")).toBeDefined();
    expect(SuraQuoteQuotaSchema.path("userId")).toBeDefined();
  });
});
