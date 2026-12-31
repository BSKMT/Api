import { normalizeDriverLicense } from "./verifik-diagnostic.helpers";
import { VerifikService } from "./verifik.service";
import {
  createFetchMockController,
  makeConfigService,
  makeJsonResponse,
} from "./verifik.test-helpers";

describe("VerifikService (Full Diagnostic & Driver License Isolation)", () => {
  const fetchMock = createFetchMockController();

  afterEach(() => {
    fetchMock.restore();
  });

  it("preserves primary 404 RUNT message when plate-only fallback returns 403 and uses driverDoc for conductor license", async () => {
    const svc = new VerifikService(makeConfigService());
    fetchMock.install((url) => {
      if (url.includes("/v2/co/runt/vehicle-by-plate-only")) {
        return makeJsonResponse(403, { message: "Forbidden endpoint" });
      }
      if (url.includes("/v2/co/runt/vehicle-by-plate")) {
        return makeJsonResponse(404, {
          code: "NotFound",
          message: "Record not found",
        });
      }
      if (url.includes("/v3/co/runt/conductor")) {
        return makeJsonResponse(200, {
          data: {
            licenses: [
              { category: "A2", dueDate: "10/10/2030", status: "ACTIVA" },
            ],
          },
        });
      }
      return makeJsonResponse(404, { message: "Not found" });
    });

    const diag = await svc.getFullVehicleDiagnostic(
      "SBQ88F",
      "900123456",
      "NIT",
      undefined,
      "PEREZ",
      { documentType: "CC", documentNumber: "1031165404" },
    );

    expect(diag.runtUnavailable).toBe(true);
    expect(diag.runtMessage).toContain("Licencia de Tránsito");
    expect(diag.runtMessage).not.toContain("no está disponible");
    expect(diag.license?.status).toBe("ACTIVA");
    expect(
      fetchMock.calls.some(
        (c) =>
          c.url.includes("/v3/co/runt/conductor") &&
          c.url.includes("documentType=CC") &&
          c.url.includes("documentNumber=1031165404"),
      ),
    ).toBe(true);
  });

  it("prioritizes active A2 motorcycle license over C3/B3/INACTIVA and maps HTTP 200 null data to NO_REGISTRA", async () => {
    const normalized = normalizeDriverLicense(
      {
        documentType: "CC",
        documentNumber: "80720995",
        driverStatus: "ACTIVO",
        infractions: { tieneMultas: "NO" },
        licenses: [
          {
            category: "C3",
            dueDate: "13/03/2028",
            expeditionDate: "13/03/2025",
            licenceNumber: "80720995",
            otExpide: "SECRETARIA DISTRITAL DE MOVILIDAD DE BOGOTA ",
            restrictions: null,
            status: "ACTIVA",
          },
          {
            category: "A2",
            dueDate: "10/11/2030",
            expeditionDate: "13/03/2025",
            licenceNumber: "80720995",
            otExpide: "SECRETARIA DISTRITAL DE MOVILIDAD DE BOGOTA ",
            restrictions: "CONDUCIR CON LENTES",
            status: "ACTIVA",
          },
          {
            category: "B3",
            dueDate: "13/03/2035",
            expeditionDate: "13/03/2025",
            licenceNumber: "80720995",
            status: "ACTIVA",
          },
          {
            category: "A2",
            dueDate: "10/11/2030",
            expeditionDate: "15/02/2024",
            status: "INACTIVA",
          },
        ],
      },
      "CC",
      "80720995",
    );

    expect(normalized.status).toBe("ACTIVA");
    expect(normalized.primaryCategory).toBe("A2");
    expect(normalized.expiryDate).toBe("2030-11-10");
    expect(normalized.activeCategories).toEqual(["A2", "C3", "B3"]);
    expect(normalized.authority).toBe(
      "SECRETARIA DISTRITAL DE MOVILIDAD DE BOGOTA",
    );
    expect(normalized.restrictions).toBe("CONDUCIR CON LENTES");
    expect(normalized.hasInfractions).toBe(false);

    const svc = new VerifikService(makeConfigService());
    fetchMock.install(() => makeJsonResponse(200, { data: null }));
    const emptyRes = await svc.getDriverLicense("CC", "1031165404", "Céspedes");
    expect(emptyRes.status).toBe("NO_REGISTRA");
    expect(fetchMock.calls[0]?.url).toContain("/v3/co/runt/conductor?");
    expect(fetchMock.calls[0]?.url).toContain("primerApellido=CESPEDES");

    // Explicit null driverDoc NEVER falls back to motorcycle owner doc (userDocHolder)
    fetchMock.clearCalls();
    fetchMock.install(() => makeJsonResponse(404, { message: "Not found" }));
    const noDriverDiag = await svc.getFullVehicleDiagnostic(
      "SBQ88F",
      "80720995",
      "CC",
      undefined,
      "CESPEDES",
      null,
    );
    expect(noDriverDiag.license).toBeNull();
    expect(fetchMock.calls.some((c) => c.url.includes("/runt/conductor"))).toBe(
      false,
    );
  });
});
