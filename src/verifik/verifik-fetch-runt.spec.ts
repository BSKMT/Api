import { Logger } from "@nestjs/common";
import {
  MAX_VERIFIK_RESPONSE_BYTES,
  executeVerifikFetch,
  normalizeVerifikBearerToken,
  validateVerifikBaseUrl,
} from "./verifik-fetch.helper";
import {
  normalizeRuntDocumentNumber,
  normalizeRuntVehicle,
} from "./verifik-runt.helpers";
import {
  createFetchMockController,
  makeConfigService,
  makeJsonResponse,
} from "./verifik.test-helpers";

describe("Verifik Fetch & RUNT Helpers Suite", () => {
  const fetchMock = createFetchMockController();

  afterEach(() => {
    fetchMock.restore();
  });

  describe("verifik-fetch.helper (SSRF, Redirects, Token Hygiene & Size Cap)", () => {
    it("enforces HTTPS official Verifik host allowlist", () => {
      const prevEnv = process.env.NODE_ENV;
      process.env.NODE_ENV = "production";
      try {
        expect(validateVerifikBaseUrl("https://api.verifik.co/")).toBe(
          "https://api.verifik.co",
        );
        expect(validateVerifikBaseUrl("https://verifik.app")).toBe(
          "https://verifik.app",
        );
        expect(validateVerifikBaseUrl("https://sandbox.verifik.co")).toBe(
          "https://sandbox.verifik.co",
        );
        expect(validateVerifikBaseUrl("http://api.verifik.co")).toBeNull();
        expect(validateVerifikBaseUrl("https://evil.example.com")).toBeNull();
        expect(
          validateVerifikBaseUrl("https://api.verifik.co.evil.com"),
        ).toBeNull();
        expect(validateVerifikBaseUrl("http://169.254.169.254")).toBeNull();
        expect(validateVerifikBaseUrl("not-a-url")).toBeNull();
      } finally {
        process.env.NODE_ENV = prevEnv;
      }
    });

    it("normalizes Bearer/JWT prefixes and rejects CRLF/whitespace tokens", () => {
      expect(normalizeVerifikBearerToken("Bearer abc.def.ghi")).toBe(
        "abc.def.ghi",
      );
      expect(normalizeVerifikBearerToken("JWT xyz.123.456")).toBe(
        "xyz.123.456",
      );
      expect(normalizeVerifikBearerToken("abc\r\nX-Injected: 1")).toBeNull();
      expect(normalizeVerifikBearerToken("abc def")).toBeNull();
      expect(normalizeVerifikBearerToken("   ")).toBeNull();
    });

    it("blocks 3xx redirects to protect the Bearer token and handles 401/403", async () => {
      const logger = new Logger("VerifikFetchTest");
      fetchMock.install(
        () =>
          new Response(null, {
            status: 302,
            headers: { location: "https://attacker.example" },
          }),
      );

      const redirectRes = await executeVerifikFetch(
        makeConfigService(),
        logger,
        "/v2/co/cedula",
        { documentType: "CC", documentNumber: "1020304050" },
      );
      expect(redirectRes.ok).toBe(false);
      if (!redirectRes.ok) {
        expect(redirectRes.reason).toBe("unavailable");
      }
      expect(fetchMock.calls[0]?.init?.redirect).toBe("manual");

      fetchMock.install(() =>
        makeJsonResponse(401, { message: "jwt expired" }),
      );
      const unauthRes = await executeVerifikFetch(
        makeConfigService(),
        logger,
        "/v2/co/cedula",
        { documentType: "CC", documentNumber: "1020304050" },
      );
      expect(unauthRes.ok).toBe(false);
      if (!unauthRes.ok) {
        expect(unauthRes.reason).toBe("unauthorized");
      }

      fetchMock.install(() =>
        makeJsonResponse(403, { message: "plan does not include endpoint" }),
      );
      const forbiddenRes = await executeVerifikFetch(
        makeConfigService(),
        logger,
        "/v2/co/runt/vehicle-by-plate-only",
        { plate: "SBQ88F" },
      );
      expect(forbiddenRes.ok).toBe(false);
      if (!forbiddenRes.ok) {
        expect(forbiddenRes.reason).toBe("forbidden");
      }
    });

    it("rejects oversized upstream responses above 1 MiB", async () => {
      const logger = new Logger("VerifikFetchCapTest");
      fetchMock.install(
        () =>
          new Response(
            JSON.stringify({ data: "x".repeat(MAX_VERIFIK_RESPONSE_BYTES) }),
            {
              status: 200,
              headers: {
                "content-type": "application/json",
                "content-length": String(MAX_VERIFIK_RESPONSE_BYTES + 100),
              },
            },
          ),
      );

      const res = await executeVerifikFetch(
        makeConfigService(),
        logger,
        "/v2/co/runt/vehicle-by-plate",
        { plate: "ABC12D" },
      );
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.reason).toBe("unavailable");
      }
    });
  });

  describe("verifik-runt.helpers (Official RUNT Response Shapes)", () => {
    it("parses official /v2/co/runt/vehicle-by-plate with cilidraje typo, SOAT & RTM", () => {
      const parsed = normalizeRuntVehicle(
        {
          informacionGeneral: {
            noPlaca: "XYZ98F",
            marca: "BMW",
            linea: "R 1250 GS",
            modelo: "2024",
            cilidraje: "1254",
            color: "NEGRO",
            tipoServicio: "PARTICULAR",
            clasificacion: "MOTOCICLETA",
            noMotor: "ENG998877",
            noChasis: "CHS112233",
            noVin: "WB10J9100R6123456",
          },
          soat: [
            {
              estado: "VIGENTE",
              noPoliza: "POL-555111",
              entidadExpideSoat: "SEGUROS MUNDIAL",
              fechaVigencia: "10/01/2026",
              fechaVencimiento: "09/01/2027",
            },
          ],
          tecnoMecanica: [
            {
              vigente: "SI",
              numeroCertificado: "RTM-777888",
              cdaExpide: "CDA BOGOTA NORTE",
              fechaExpedicion: "15/02/2026",
              fechaVigencia: "15/02/2027",
            },
          ],
        },
        "vfk-001",
        "FALLBACK",
      );

      expect(parsed.plate).toBe("XYZ98F");
      expect(parsed.brand).toBe("BMW");
      expect(parsed.modelLine).toBe("R 1250 GS");
      expect(parsed.year).toBe(2024);
      expect(parsed.displacementCc).toBe(1254);
      expect(parsed.engineNumber).toBe("ENG998877");
      expect(parsed.vinOrChassis).toBe("WB10J9100R6123456");
      expect(parsed.soat).toEqual({
        status: "VIGENTE",
        policyNumber: "POL-555111",
        insuranceCompany: "SEGUROS MUNDIAL",
        startDate: "2026-01-10",
        expiryDate: "2027-01-09",
      });
      expect(parsed.rtm).toEqual({
        status: "VIGENTE",
        certificateNumber: "RTM-777888",
        cdaName: "CDA BOGOTA NORTE",
        expeditionDate: "2026-02-15",
        expiryDate: "2027-02-15",
      });
    });

    it("parses /v2/co/runt/vehiculo basic & SOAT/techReview boolean variants", () => {
      const parsed = normalizeRuntVehicle(
        {
          vehicleInformation: {
            plate: "KTM45G",
            brand: "KTM",
            line: "890 ADVENTURE",
            model: "2023",
            cilindraje: "889",
          },
          soat: {
            valid: true,
            soatNumber: "SOAT-009",
            insuranceCompany: "SURA",
            coverageStartDate: "01/03/2026",
            dueDate: "01/03/2027",
          },
          techReview: {
            valid: false,
            reviewNumber: "REV-123",
            cdaName: "CDA CENTRO",
            dueDate: "01/01/2025",
          },
        },
        "vfk-002",
        "KTM45G",
      );

      expect(parsed.brand).toBe("KTM");
      expect(parsed.modelLine).toBe("890 ADVENTURE");
      expect(parsed.soat?.status).toBe("VIGENTE");
      expect(parsed.soat?.policyNumber).toBe("SOAT-009");
      expect(parsed.soat?.expiryDate).toBe("2027-03-01");
      expect(parsed.rtm?.status).toBe("VENCIDA");
      expect(parsed.rtm?.certificateNumber).toBe("REV-123");
    });

    it("enforces digits-only for CC/CE/PPT/PEP/NIT and alphanumeric for PA/CD", () => {
      expect(normalizeRuntDocumentNumber("CE", "CE-123.456")).toBe("123456");
      expect(normalizeRuntDocumentNumber("PPT", "0001234567")).toBe(
        "0001234567",
      );
      expect(normalizeRuntDocumentNumber("PA", "ab-98765")).toBe("AB98765");
    });
  });
});
