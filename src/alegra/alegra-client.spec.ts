import { Logger } from "@nestjs/common";
import {
  isAllowedAlegraPdfUrl,
  isValidAlegraId,
  mapPaymentMethod,
  sanitizeAlegraErrorForUser,
} from "./alegra.constants";
import {
  getAlegraBaseUrl,
  isAlegraConfigured,
  makeAlegraDetailedRequest,
} from "./alegra-http.client";
import { isInvalidUnspscProductKey } from "./alegra-invoice.helpers";
import { classifyAlegraCreateInvoiceError } from "./alegra-api.helpers";
import { createConfigMock } from "./alegra.test-helpers";

describe("Alegra DIAN 2.1 validators & HTTP client protection", () => {
  const logger = new Logger("AlegraClientSpec");

  beforeEach(() => {
    jest.restoreAllMocks();
  });

  describe("DIAN 2.1 payment methods & validators", () => {
    it("maps Colombian payment methods to valid DIAN 2.1 enums (never invalid TRANSFER)", () => {
      expect(mapPaymentMethod("NEQUI")).toEqual({
        invoice: "DEBIT_TRANSFER",
        payment: "transfer",
      });
      expect(mapPaymentMethod("DAVIPLATA")).toEqual({
        invoice: "DEBIT_TRANSFER",
        payment: "transfer",
      });
      expect(mapPaymentMethod("BOTON_BANCOLOMBIA")).toEqual({
        invoice: "DEBIT_TRANSFER",
        payment: "transfer",
      });
      expect(mapPaymentMethod("PSE")).toEqual({
        invoice: "DEBIT_TRANSFER",
        payment: "transfer",
      });
      expect(mapPaymentMethod("DEPOSIT")).toEqual({
        invoice: "BANK_DEPOSIT",
        payment: "deposit",
      });
      expect(mapPaymentMethod("CREDIT_CARD")).toEqual({
        invoice: "CREDIT_CARD",
        payment: "credit-card",
      });
    });

    it("enforces strict HTTPS Alegra PDF host allowlist and valid IDs", () => {
      expect(
        isAllowedAlegraPdfUrl(
          "https://cdn3.alegra.com/invoices/pdf/sample-FEV23.pdf?Expires=123",
        ),
      ).toBe(true);
      expect(isAllowedAlegraPdfUrl("http://cdn3.alegra.com/test.pdf")).toBe(
        false,
      );
      expect(
        isAllowedAlegraPdfUrl("https://cdn3.alegra.com.evil.com/test.pdf"),
      ).toBe(false);
      expect(
        isAllowedAlegraPdfUrl("https://user:pass@cdn3.alegra.com/test.pdf"),
      ).toBe(false);

      expect(isValidAlegraId("29")).toBe(true);
      expect(isValidAlegraId("0")).toBe(false);
      expect(isValidAlegraId("../invoices")).toBe(false);
    });

    it("sanitizes internal Alegra errors before returning them to end users", () => {
      expect(
        sanitizeAlegraErrorForUser("ALEGRA_ITEM_ID missing in env"),
      ).not.toContain("ALEGRA_ITEM_ID");
      expect(
        sanitizeAlegraErrorForUser("Failed to create/find contact"),
      ).toContain("datos fiscales");
      expect(
        classifyAlegraCreateInvoiceError(
          402,
          JSON.stringify({
            code: 900,
            message: "Has llegado al límite de facturas en tu plan actual.",
          }),
        ),
      ).toBe("ALEGRA_HTTP_402_PLAN_LIMIT");
      const safeQuotaMsg = sanitizeAlegraErrorForUser(
        "ALEGRA_HTTP_402_PLAN_LIMIT",
      );
      expect(safeQuotaMsg).toContain("temporalmente pausada");
      expect(safeQuotaMsg).not.toContain("402");
      expect(safeQuotaMsg).not.toContain("plan");
      expect(
        classifyAlegraCreateInvoiceError(
          400,
          JSON.stringify({
            message:
              "no cumple con las validaciones necesarias: El campo código del producto/servicio seleccionado es inválido.",
          }),
        ),
      ).toBe("ALEGRA_HTTP_400_INVALID_PRODUCT_KEY");
      const safeProductKeyMsg = sanitizeAlegraErrorForUser(
        "ALEGRA_HTTP_400_INVALID_PRODUCT_KEY",
      );
      expect(safeProductKeyMsg).toContain("catálogo fiscal");
      expect(safeProductKeyMsg).not.toContain("400");
      expect(safeProductKeyMsg).not.toContain("productKey");
      expect(sanitizeAlegraErrorForUser(null)).toBeNull();
    });

    it("detects invalid UNSPSC class-level productKey codes ending in 00", () => {
      expect(isInvalidUnspscProductKey(null)).toBe(false);
      expect(isInvalidUnspscProductKey(undefined)).toBe(false);
      expect(isInvalidUnspscProductKey("")).toBe(false);
      expect(isInvalidUnspscProductKey("53102902")).toBe(false);
      expect(isInvalidUnspscProductKey("94121510")).toBe(false);
      expect(isInvalidUnspscProductKey("94121500")).toBe(true);
      expect(isInvalidUnspscProductKey("941215")).toBe(true);
      expect(isInvalidUnspscProductKey("INVALID")).toBe(true);
    });
  });

  describe("HTTP client SSRF & redirect protection", () => {
    it("reads boolean ALEGRA_ENABLED from ConfigService and locks production base URL", () => {
      const cfg = createConfigMock({
        ALEGRA_ENABLED: true,
        ALEGRA_EMAIL: "billing@bskmt.com",
        ALEGRA_TOKEN: "secret-token",
        ALEGRA_API_URL: "https://evil.example.com/api/v1",
        NODE_ENV: "production",
      });
      expect(isAlegraConfigured(cfg)).toBe(true);
      expect(getAlegraBaseUrl(cfg)).toBe("https://api.alegra.com/api/v1");
    });

    it("blocks 3xx redirects on outbound Alegra requests", async () => {
      const cfg = createConfigMock({
        ALEGRA_ENABLED: true,
        ALEGRA_EMAIL: "billing@bskmt.com",
        ALEGRA_TOKEN: "secret-token",
        ALEGRA_API_URL: "https://api.alegra.com/api/v1",
        ALEGRA_TIMEOUT_MS: 10000,
      });

      const fetchSpy = jest.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { location: "https://attacker.example/steal" },
        }),
      );

      const redirectRes = await makeAlegraDetailedRequest(
        cfg,
        logger,
        "POST",
        "/invoices",
        { test: true },
      );
      expect(redirectRes.ok).toBe(false);
      expect(redirectRes.status).toBe(302);
      expect(fetchSpy).toHaveBeenCalledWith(
        "https://api.alegra.com/api/v1/invoices",
        expect.objectContaining({ redirect: "manual" }),
      );
    });
  });
});
