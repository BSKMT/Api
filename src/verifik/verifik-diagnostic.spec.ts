import {
  normalizeDriverLicense,
  normalizeFines,
  normalizeSinister,
  normalizeTaxes,
} from "./verifik-diagnostic.helpers";

describe("verifik-diagnostic.helpers (SIMIT, Bogotá Tax, Sinister, Driver)", () => {
  it("normalizes nested SIMIT value.value.data and Bogotá fines[]", () => {
    const simit = normalizeFines({
      value: {
        value: {
          data: {
            multas: [
              {
                NúmeroComparendo: "110010000123",
                valorPagar: "$650.000",
                fechaComparendo: "2026-04-10",
                organismoTransito: "BOGOTA",
                infracciones: [
                  {
                    codigoInfraccion: "C29",
                    descripcionInfraccion: "Exceso de velocidad",
                  },
                ],
              },
            ],
          },
        },
      },
    });
    expect(simit.totalFines).toBe(1);
    expect(simit.totalAmount).toBe(650000);
    expect(simit.fines[0]?.id).toBe("110010000123");
    expect(simit.fines[0]?.infractionCode).toBe("C29");

    const bogota = normalizeFines({
      fines: [
        {
          number: "99887766",
          type: "Comparendo",
          status: "Pendiente de pago",
          impositionDate: "2026-05-01",
          pendingBalance: 572600,
          impositionMedium: "Cámara salvavidas",
        },
      ],
    });
    expect(bogota.totalFines).toBe(1);
    expect(bogota.totalAmount).toBe(572600);
    expect(bogota.fines[0]?.id).toBe("99887766");
    expect(bogota.fines[0]?.authority).toBe(
      "Secretaría Distrital de Movilidad",
    );
  });

  it("parses Bogotá tax obligation.vehicle[] and NEVER fabricates AL_DIA on null", () => {
    expect(normalizeTaxes(null, "ABC12D").status).toBe("DESCONOCIDO");

    const overdue = normalizeTaxes(
      {
        obligation: {
          vehicle: [
            {
              obligationStatus: "Moroso",
              taxableYear: "2025",
              totalToPay: 420000,
            },
          ],
        },
      },
      "ABC12D",
    );
    expect(overdue.status).toBe("PENDIENTE");
    expect(overdue.pendingYears).toEqual(["2025"]);
    expect(overdue.totalAmount).toBe(420000);

    const clean = normalizeTaxes({ obligation: { vehicle: [] } }, "ABC12D");
    expect(clean.status).toBe("AL_DIA");
  });

  it("parses Fasecolda singular sinister[] and NEVER fabricates LIMPIO on null", () => {
    expect(normalizeSinister(null, "ABC12D").status).toBe("DESCONOCIDO");

    const withHistory = normalizeSinister(
      {
        sinister: [
          {
            id: "SIN-1",
            accidentDate: "2025-07-12",
            protection: "Pérdida parcial daños",
          },
        ],
      },
      "ABC12D",
    );
    expect(withHistory.status).toBe("CON_HISTORIAL");
    expect(withHistory.sinisterCount).toBe(1);
    expect(withHistory.records[0]?.date).toBe("2025-07-12");
    expect(withHistory.records[0]?.type).toBe("Pérdida parcial daños");

    expect(normalizeSinister({ sinister: [] }, "ABC12D").status).toBe("LIMPIO");
  });

  it("normalizes official RUNT conductor licenses[]", () => {
    const lic = normalizeDriverLicense(
      {
        documentType: "CC",
        documentNumber: "1020304050",
        driverStatus: "ACTIVO",
        licenses: [
          {
            category: "A2",
            expeditionDate: "12/05/2018",
            dueDate: "12/05/2028",
            status: "ACTIVA",
          },
        ],
      },
      "CC",
      "1020304050",
    );
    expect(lic.status).toBe("ACTIVA");
    expect(lic.categories[0]?.category).toBe("A2");
    expect(lic.expiryDate).toBe("2028-05-12");
    expect(lic.expeditionDate).toBe("2018-05-12");
  });
});
