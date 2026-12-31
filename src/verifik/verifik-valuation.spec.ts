import {
  normalizeValuation,
  sanitizeSibgaCertificateUrl,
} from "./verifik-diagnostic.helpers";

describe("verifik-valuation.helpers (Fasecolda & SIBGA)", () => {
  it("scales Fasecolda valueModel[] from thousands to COP and reads SIBGA commercialValue", () => {
    const val = normalizeValuation(
      {
        code: "01601234",
        valueModel: [
          { modelo: 2023, valor: 32500 },
          { modelo: 2024, valor: 36800 },
        ],
      },
      {
        period: 2026,
        model: 2022,
        valuation: { commercialValue: 6787000, period: 2026, model: 2022 },
        valuesByModel: [
          { model: 2022, commercialValue: 6787000 },
          { model: 2025, commercialValue: 8290000 },
        ],
        matched: {
          avalId: "83299603",
          vehicleType: { id: "6", name: "MOTOCICLETAS Y MOTOCARROS" },
          vehicleClass: { id: "7", name: "MOTOCICLETA" },
          brand: { id: "100", name: "HONDA" },
          line: { id: "18953", name: "CB 160F STD" },
          score: 1,
          cylinderCapacity: "162",
        },
        confidence: {
          overall: "exact",
          brand: { score: 1, tier: "exact" },
          line: { score: 1, tier: "exact" },
          vehicleClass: { score: 1, tier: "exact" },
        },
        needsReview: false,
        alternatives: [
          {
            brand: { name: "HONDA" },
            line: { name: "CB 160F DLX" },
            vehicleClass: { name: "MOTOCICLETA" },
            score: 0.725,
          },
        ],
        certificateUrl:
          "https://web.mintransporte.gov.co/Sibga/Home/GenerarCertificado?id=83299603&modelo=2022&periodo=2026&nombre=Juan&documento=12345",
        runtSource: {
          marca: "HONDA",
          linea: "CB 160F STD",
          modelo: "2022",
          cilindraje: "162",
          claseVehiculo: "MOTOCICLETA",
          tipoCarroceria: "SIN CARROCERIA",
          tipoCombustible: "GASOLINA",
          tipoServicio: "Particular",
          pasajerosSentados: "2",
        },
        source: "SIBGA",
      },
      "SBQ88F",
      2024,
    );
    expect(val.fasecoldaCode).toBe("01601234");
    expect(val.fasecoldaValue).toBe(36_800_000);
    expect(val.sibgaValuation).toBe(6_787_000);
    expect(val.status).toBe("VERIFICADO");
    expect(val.details?.avalId).toBe("83299603");
    expect(val.details?.period).toBe(2026);
    expect(val.details?.modelYear).toBe(2022);
    expect(val.details?.matched?.line).toBe("CB 160F STD");
    expect(val.details?.confidence?.overall).toBe("exact");
    expect(val.details?.valuesByModel).toEqual([
      { model: 2025, commercialValue: 8_290_000 },
      { model: 2022, commercialValue: 6_787_000 },
    ]);
    expect(val.details?.fasecoldaValuesByModel).toEqual([
      { model: 2024, commercialValue: 36_800_000 },
      { model: 2023, commercialValue: 32_500_000 },
    ]);
    expect(val.details?.alternatives).toHaveLength(1);
    expect(val.details?.runtSource?.fuelType).toBe("GASOLINA");
    expect(val.details?.certificateUrl).toBe(
      "https://web.mintransporte.gov.co/Sibga/Home/GenerarCertificado?id=83299603&modelo=2022&periodo=2026&nombre=&documento=",
    );
  });

  it("extracts rich motorcycle-only Fasecolda catalog specs, BCPP 0km value, and matchConfidence while filtering car noise", () => {
    const val = normalizeValuation(
      {
        absShow: "NO",
        airbags: "50",
        airconditioningShow: "NO",
        bcpp: "9500",
        brakes: "DISCO/TAMBOR",
        capacityPassengers: "2",
        category: "MOTOS",
        class: "MOTOCICLETA",
        code: "03457051",
        country: "COL",
        cylinderCapacity: "163",
        doors: "0",
        foodSystem: "CARBURACION ",
        fuel: "GASOLINA",
        homoloCode: "03417184",
        importedShow: "NO",
        line1: "CB",
        line2: "160F STD",
        line3: "MT 160CC",
        marke: "HONDA",
        matchConfidence: "0.91",
        matchSource: "cross_source_match",
        matchDetails: {
          penalties: ["-0.09 on line/trim text: extra catalog token (MT)"],
        },
        power: "15",
        rearSuspension: "SENCILLA",
        reverseCameraShow: "NO DISPONIBLE",
        service: "PARTICULAR",
        tachometer: "DIGITAL",
        traction: "TRASERA",
        transmission: "2X1",
        typeAddress: "NO APLICA",
        typeBox: "MECANICA",
        typeHeadlights: "HALOGENO",
        typology: "TURISMO (BÁSICAS-NAKED-CUSTOM)",
        weight: "128",
        year: "2022",
        valueModel: [
          { estado: "USADO", modelo: "2022", valor: "6500" },
          { estado: "USADO", modelo: "2021", valor: "6200" },
          { estado: "USADO", modelo: "2020", valor: "5900" },
        ],
      },
      null,
      "SBQ88F",
      2022,
    );

    expect(val.fasecoldaCode).toBe("03457051");
    expect(val.fasecoldaValue).toBe(6_500_000);
    expect(val.details?.modelYear).toBe(2022);
    expect(val.details?.fasecoldaValuesByModel).toEqual([
      { model: 2022, commercialValue: 6_500_000, condition: "USADO" },
      { model: 2021, commercialValue: 6_200_000, condition: "USADO" },
      { model: 2020, commercialValue: 5_900_000, condition: "USADO" },
    ]);

    const f = val.details?.fasecolda;
    expect(f).toBeDefined();
    expect(f?.code).toBe("03457051");
    expect(f?.homoloCode).toBe("03417184");
    expect(f?.referenceName).toBe("CB 160F STD MT 160CC");
    expect(f?.brand).toBe("HONDA");
    expect(f?.typology).toBe("TURISMO (BÁSICAS-NAKED-CUSTOM)");
    expect(f?.bcppValue).toBe(9_500_000);
    expect(f?.matchConfidence).toBe(0.91);
    expect(f?.powerHp).toBe(15);
    expect(f?.weightKg).toBe(128);
    expect(f?.brakes).toBe("DISCO/TAMBOR");
    expect(f?.hasAbs).toBe(false);
    expect(f?.fuelSystem).toBe("CARBURACION");
    expect(f?.gearboxType).toBe("MECANICA");
    expect(f?.transmission).toBe("2X1");
    expect(f?.traction).toBe("TRASERA");
    expect(f?.rearSuspension).toBe("SENCILLA");
    expect(f?.headlightsType).toBe("HALOGENO");
    expect(f?.tachometer).toBe("DIGITAL");
    expect(f?.imported).toBe(false);
    expect(f?.country).toBe("COL");
    expect(f?.penalties).toHaveLength(1);
    // Car-only noise fields must never leak
    expect("airbags" in (f as Record<string, unknown>)).toBe(false);
    expect("doors" in (f as Record<string, unknown>)).toBe(false);
  });

  it("enforces HTTPS mintransporte.gov.co allowlist on SIBGA certificateUrl", () => {
    expect(
      sanitizeSibgaCertificateUrl(
        "https://web.mintransporte.gov.co/Sibga/Home/GenerarCertificado?id=1",
      ),
    ).toContain(
      "https://web.mintransporte.gov.co/Sibga/Home/GenerarCertificado",
    );
    expect(
      sanitizeSibgaCertificateUrl(
        "http://web.mintransporte.gov.co/Sibga/Home/GenerarCertificado?id=1",
      ),
    ).toBeNull();
    expect(
      sanitizeSibgaCertificateUrl("https://evil.example.com/cert.pdf"),
    ).toBeNull();
    expect(sanitizeSibgaCertificateUrl("javascript:alert(1)")).toBeNull();
  });
});
