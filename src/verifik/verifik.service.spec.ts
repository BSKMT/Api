import { VerifikService } from "./verifik.service";
import {
  createFetchMockController,
  makeConfigService,
  makeJsonResponse,
} from "./verifik.test-helpers";

describe("VerifikService (Billing Policy, Fallback Rules & Endpoints)", () => {
  const fetchMock = createFetchMockController();

  afterEach(() => {
    fetchMock.restore();
  });

  it("calls /v2/co/runt/vehicle-by-plate first and does NOT double-bill on 404", async () => {
    const svc = new VerifikService(makeConfigService());
    fetchMock.install(() =>
      makeJsonResponse(404, { code: "NotFound", message: "Not found" }),
    );

    const res = await svc.verifyRuntVehicle("CC", "1020304050", "ABC12D");
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.reason).toBe("not_found");
    }
    expect(fetchMock.calls).toHaveLength(1);
    expect(fetchMock.calls[0]?.url).toContain("/v2/co/runt/vehicle-by-plate?");
  });

  it("falls back to /v2/co/runt/vehiculo ONLY when primary returns unavailable (409 out-of-service / 5xx)", async () => {
    const svc = new VerifikService(makeConfigService());
    fetchMock.install((url) => {
      if (url.includes("/v2/co/runt/vehicle-by-plate")) {
        return makeJsonResponse(409, {
          code: "Conflict",
          message: "Endpoint_out_of_service",
        });
      }
      return makeJsonResponse(200, {
        id: "vfk-fallback",
        data: {
          vehicle: {
            placa: "ABC12D",
            marca: "YAMAHA",
            linea: "MT-09",
            modelo: "2024",
            cilindraje: "890",
          },
        },
      });
    });

    const res = await svc.verifyRuntVehicle("CC", "1020304050", "ABC12D");
    expect(res.ok).toBe(true);
    expect(fetchMock.calls).toHaveLength(2);
    expect(fetchMock.calls[0]?.url).toContain("/v2/co/runt/vehicle-by-plate?");
    expect(fetchMock.calls[1]?.url).toContain("/v2/co/runt/vehiculo?");
  });

  it("rejects unsupported RUNT doc types without spending quota", async () => {
    const svc = new VerifikService(makeConfigService());
    fetchMock.install(() => makeJsonResponse(200, { data: {} }));

    const res = await svc.verifyRuntVehicle("PPT", "1234567", "ABC12D");
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.reason).toBe("invalid_input");
    }
    expect(fetchMock.calls).toHaveLength(0);
  });

  it("uses /v2/co/simit/consultar/placa + /v2/co/bogota/vehicle/fines and returns DESCONOCIDO if both fail", async () => {
    const svc = new VerifikService(makeConfigService());
    fetchMock.install(() =>
      makeJsonResponse(500, { message: "Internal error" }),
    );

    const res = await svc.getVehicleFines("ABC12D");
    expect(res.status).toBe("DESCONOCIDO");
    expect(fetchMock.calls).toHaveLength(2);
    expect(fetchMock.calls[0]?.url).toContain(
      "/v2/co/simit/consultar/placa?plate=ABC12D",
    );
    expect(fetchMock.calls[1]?.url).toContain(
      "/v2/co/bogota/vehicle/fines?plate=ABC12D",
    );
  });

  it("sends plate + documentType + documentNumber to /v2/co/bogota/vehicle/tax and skips call if doc unsupported", async () => {
    const svc = new VerifikService(makeConfigService());
    fetchMock.install(() =>
      makeJsonResponse(200, { data: { obligation: { vehicle: [] } } }),
    );

    const skipped = await svc.getVehicleTaxes("ABC12D", "CE", "123456");
    expect(skipped.status).toBe("DESCONOCIDO");
    expect(fetchMock.calls).toHaveLength(0);

    const ok = await svc.getVehicleTaxes("ABC12D", "CC", "1020304050");
    expect(ok.status).toBe("AL_DIA");
    expect(fetchMock.calls).toHaveLength(1);
    expect(fetchMock.calls[0]?.url).toContain("/v2/co/bogota/vehicle/tax?");
    expect(fetchMock.calls[0]?.url).toContain("documentType=CC");
    expect(fetchMock.calls[0]?.url).toContain("documentNumber=1020304050");
  });

  it("uses Basic /v3/co/runt/conductor when primerApellido is provided and blocks PA without surname", async () => {
    const svc = new VerifikService(makeConfigService());
    fetchMock.install(() =>
      makeJsonResponse(200, {
        data: {
          licenses: [
            {
              category: "A2",
              dueDate: "10/10/2030",
              status: "ACTIVA",
            },
          ],
        },
      }),
    );

    const paBlocked = await svc.getDriverLicense("PA", "AB12345");
    expect(paBlocked.status).toBe("DESCONOCIDO");
    expect(fetchMock.calls).toHaveLength(0);

    const v3 = await svc.getDriverLicense("CC", "1020304050", "PEREZ");
    expect(v3.status).toBe("ACTIVA");
    expect(fetchMock.calls[0]?.url).toContain("/v3/co/runt/conductor?");
    expect(fetchMock.calls[0]?.url).toContain("primerApellido=PEREZ");
  });

  it("classifies 409 out-of-service as unavailable vs 409 MissingParameter as invalid_input without leaking raw text", async () => {
    const svc = new VerifikService(makeConfigService());
    fetchMock.install(() =>
      makeJsonResponse(409, {
        code: "Conflict",
        message: "Endpoint_out_of_service: internal_proxy_secret_leak",
      }),
    );

    const outRes = await svc.verifyCedula("1020304050");
    expect(outRes.ok).toBe(false);
    if (!outRes.ok) {
      expect(outRes.reason).toBe("unavailable");
      expect(outRes.message).not.toContain("internal_proxy_secret_leak");
    }

    fetchMock.install(() =>
      makeJsonResponse(409, {
        code: "MissingParameter",
        message: "documentNumber invalid internal_secret",
      }),
    );

    const paramRes = await svc.verifyCedula("1020304050");
    expect(paramRes.ok).toBe(false);
    if (!paramRes.ok) {
      expect(paramRes.reason).toBe("invalid_input");
      expect(paramRes.message).not.toContain("internal_secret");
    }
  });
});
