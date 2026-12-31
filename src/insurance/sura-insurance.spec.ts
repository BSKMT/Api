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
import {
  deriveDepartmentCodeFromDaneCity,
  findDaneCityByCode,
  findDaneCityByName,
  searchDaneCities,
} from "./sura-dane-catalog";
import { SuraIntegrationConfigSchema } from "./schemas/sura-integration-config.schema";
import { SuraQuoteSchema } from "./schemas/sura-quote.schema";
import { SuraPolicyIssuanceSchema } from "./schemas/sura-policy-issuance.schema";
import { SuraQuoteQuotaSchema } from "./schemas/sura-quote-quota.schema";
import {
  SAMPLE_MIXED_SURA_QUOTE_NODES,
  VALID_SURA_ADDRESS,
} from "./sura-insurance.test-helpers";

describe("SURA Movilidad Integration — Mappers, Catalog & Schemas", () => {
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
          direccion: VALID_SURA_ADDRESS,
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
        direccion: VALID_SURA_ADDRESS,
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
          direccion: VALID_SURA_ADDRESS,
        },
        {
          tipoBeneficiario: "OnerosoLeasing",
          tipoIdentificacion: "NIT",
          numeroIdentificacion: "860002964",
          nombre: "LEASING B",
          nombreComercial: "LEASING B",
          celular: "6015550001",
          correoElectronico: "b@leasing.co",
          direccion: VALID_SURA_ADDRESS,
        },
      ]),
    ).toThrow(/mutuamente excluyentes/i);
  });

  it("normalizes mixed SURA quote responses (Exitoso + ErrorDeNegocio)", () => {
    const normalized = normalizeSuraQuoteNodes(SAMPLE_MIXED_SURA_QUOTE_NODES);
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
