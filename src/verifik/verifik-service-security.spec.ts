import { validateVerifikBaseUrl } from "./verifik-fetch.helper";
import {
  normalizeValuation,
  sanitizeSibgaCertificateUrl,
} from "./verifik-diagnostic.helpers";
import { VerifikService } from "./verifik.service";
import {
  createFetchMockController,
  makeConfigService,
  makeJsonResponse,
} from "./verifik.test-helpers";

describe("VerifikService (Security Hardening, Credits & Identity Policy)", () => {
  const fetchMock = createFetchMockController();

  afterEach(() => {
    fetchMock.restore();
  });

  it("short-circuits getVehicleValuation on invalid plates (zero Verifik calls), rejects userInfo/port in SIBGA URLs, and parses decimal Fasecolda power/weight safely", async () => {
    const svc = new VerifikService(makeConfigService());
    fetchMock.clearCalls();
    fetchMock.install(() => makeJsonResponse(200, { data: {} }));

    const invalidVal = await svc.getVehicleValuation("AB1");
    expect(invalidVal.status).toBe("DESCONOCIDO");
    expect(fetchMock.calls).toHaveLength(0);

    expect(
      sanitizeSibgaCertificateUrl(
        "https://user:pass@web.mintransporte.gov.co/sibga?id=1",
      ),
    ).toBeNull();
    expect(
      sanitizeSibgaCertificateUrl(
        "https://web.mintransporte.gov.co:8443/sibga?id=1",
      ),
    ).toBeNull();

    const decVal = normalizeValuation(
      {
        code: "03457051",
        power: "14.8",
        weight: "142.4",
        valueModel: [{ modelo: 2022, valor: 6400 }],
      },
      null,
      "SBQ88F",
      2022,
    );
    expect(decVal.details?.fasecolda?.powerHp).toBe(15);
    expect(decVal.details?.fasecolda?.weightKg).toBe(142);
  });

  it("calls standard /v2/co/cedula directly with documentType=CC (never /premium) and classifies 403, 429, and 401 in a single request", async () => {
    const svc = new VerifikService(makeConfigService());
    fetchMock.clearCalls();
    fetchMock.install(() =>
      makeJsonResponse(200, {
        id: "vfk-std-cc",
        data: {
          documentType: "CC",
          documentNumber: "1020304050",
          firstName: "JUAN CARLOS",
          lastName: "PEREZ GOMEZ",
          fullName: "JUAN CARLOS PEREZ GOMEZ",
          arrayName: ["JUAN", "CARLOS", "PEREZ", "GOMEZ"],
        },
      }),
    );

    const okRes = await svc.verifyCedula("1020304050");
    expect(okRes.ok).toBe(true);
    expect(fetchMock.calls).toHaveLength(1);
    expect(fetchMock.calls[0]?.url).toContain("/v2/co/cedula?");
    expect(fetchMock.calls[0]?.url).not.toContain("/premium");
    expect(fetchMock.calls[0]?.url).toContain("documentType=CC");
    expect(fetchMock.calls[0]?.url).toContain("documentNumber=1020304050");

    fetchMock.clearCalls();
    fetchMock.install(() =>
      makeJsonResponse(403, {
        code: "InsufficientCredits",
        message: "Insufficient balance in wallet",
      }),
    );
    const creditRes = await svc.verifyCedula("1020304050");
    expect(creditRes.ok).toBe(false);
    expect(fetchMock.calls).toHaveLength(1);
    if (!creditRes.ok) {
      expect(creditRes.reason).toBe("forbidden");
      expect(creditRes.upstreamStatus).toBe(403);
    }

    fetchMock.clearCalls();
    fetchMock.install(() =>
      makeJsonResponse(429, { message: "Too Many Requests" }),
    );
    const rateRes = await svc.verifyCedula("1020304050");
    expect(rateRes.ok).toBe(false);
    expect(fetchMock.calls).toHaveLength(1);

    fetchMock.clearCalls();
    fetchMock.install(() => makeJsonResponse(401, { message: "jwt expired" }));
    const unauthRes = await svc.verifyCedula("1020304050");
    expect(unauthRes.ok).toBe(false);
    expect(fetchMock.calls).toHaveLength(1);
  });

  it("VFK-02/05/09: handles 402 credits, 400 invalid_input, blocks owners fallback & TI driver lookup, reuses preverifiedVehicle, and hardens base URL", async () => {
    // Base URL SSRF hardening: reject credentials and non-standard ports
    expect(
      validateVerifikBaseUrl("https://user:pass@api.verifik.co"),
    ).toBeNull();
    expect(validateVerifikBaseUrl("https://api.verifik.co:8443")).toBeNull();
    expect(validateVerifikBaseUrl("https://api.verifik.co/")).toBe(
      "https://api.verifik.co",
    );

    const svc = new VerifikService(makeConfigService());

    // HTTP 402 Payment Required -> forbidden + insufficient_credits
    fetchMock.clearCalls();
    fetchMock.install(() =>
      makeJsonResponse(402, { message: "Payment Required" }),
    );
    const payRes = await svc.verifyCedula("1020304050");
    expect(payRes.ok).toBe(false);
    if (!payRes.ok) {
      expect(payRes.reason).toBe("forbidden");
      expect(payRes.upstreamStatus).toBe(402);
      expect(payRes.upstreamCode).toBe("insufficient_credits");
    }

    // HTTP 400 Bad Request -> invalid_input (never 503 unavailable)
    fetchMock.clearCalls();
    fetchMock.install(() =>
      makeJsonResponse(400, { message: "Invalid documentNumber" }),
    );
    const badRes = await svc.verifyCedula("1020304050");
    expect(badRes.ok).toBe(false);
    if (!badRes.ok) {
      expect(badRes.reason).toBe("invalid_input");
      expect(badRes.upstreamStatus).toBe(400);
    }

    // getFullVehicleDiagnostic short-circuits ALL downstream calls (including driver license) on 401/402/403
    fetchMock.clearCalls();
    fetchMock.install(() =>
      makeJsonResponse(402, { message: "Credits exhausted" }),
    );
    const authFailDiag = await svc.getFullVehicleDiagnostic(
      "SBQ88F",
      "1031165404",
      "CC",
      undefined,
      "PEREZ",
      { documentType: "CC", documentNumber: "1031165404" },
    );
    expect(authFailDiag.runtUnavailable).toBe(true);
    expect(authFailDiag.license).toBeNull();
    expect(fetchMock.calls).toHaveLength(1);
    expect(fetchMock.calls[0]?.url).toContain("/v2/co/runt/vehicle-by-plate?");

    // verifyRuntVehicleByPlate NEVER silently falls back to 6-credit /v2/co/runt/vehiculo/owners
    fetchMock.clearCalls();
    fetchMock.install(() =>
      makeJsonResponse(503, { message: "Upstream maintenance" }),
    );
    const plateRes = await svc.verifyRuntVehicleByPlate("SBQ88F");
    expect(plateRes.ok).toBe(false);
    expect(fetchMock.calls).toHaveLength(1);
    expect(fetchMock.calls[0]?.url).toContain(
      "/v2/co/runt/vehicle-by-plate-only",
    );

    // verifyRuntVehicleOwners uses official /v2/co/runt/vehiculo/owners path
    fetchMock.clearCalls();
    fetchMock.install(() =>
      makeJsonResponse(200, {
        id: "vfk-own",
        data: { plate: "SBQ88F", brand: "HONDA", line: "CB160F" },
      }),
    );
    const ownRes = await svc.verifyRuntVehicleOwners("SBQ88F");
    expect(ownRes.ok).toBe(true);
    expect(fetchMock.calls[0]?.url).toContain("/v2/co/runt/vehiculo/owners");

    // getDriverLicense rejects unsupported TI without calling Verifik
    fetchMock.clearCalls();
    fetchMock.install(() => makeJsonResponse(200, { data: {} }));
    const tiRes = await svc.getDriverLicense("TI", "1031165404", "PEREZ");
    expect(tiRes.status).toBe("NO_REGISTRA");
    expect(fetchMock.calls).toHaveLength(0);

    // getFullVehicleDiagnostic reuses preverifiedVehicle without duplicate RUNT lookup
    fetchMock.clearCalls();
    fetchMock.install(() => makeJsonResponse(404, { message: "Not found" }));
    const preverifiedDiag = await svc.getFullVehicleDiagnostic(
      {
        plate: "SBQ88F",
        preverifiedVehicle: {
          ownershipVerified: true,
          record: {
            plate: "SBQ88F",
            brand: "HONDA",
            modelLine: "CB160F",
            year: 2022,
            displacementCc: 162,
            color: "ROJO",
            serviceType: "PARTICULAR",
            classType: "MOTOCICLETA",
            engineNumber: null,
            vinOrChassis: null,
            soat: null,
            rtm: null,
            verifikId: "vfk-pre-1",
          },
        },
      },
      "1031165404",
      "CC",
      undefined,
      "PEREZ",
      null,
    );
    expect(preverifiedDiag.runtUnavailable).toBe(false);
    expect(preverifiedDiag.ownershipVerified).toBe(true);
    expect(
      fetchMock.calls.some((c) =>
        c.url.includes("/v2/co/runt/vehicle-by-plate"),
      ),
    ).toBe(false);
  });
});
