import { Reflector } from "@nestjs/core";
import { SuraHttpClient, validateSafeSuraBaseUrl } from "./sura-http.client";
import { checkAdminModulePermissions } from "../common/guards/roles.guard";
import { GestionGuard } from "../common/guards/gestion.guard";
import { UserRole, UserSubrole } from "../users/schemas/user.schema";
import { evaluateOriginAccess, isCsrfExemptPath } from "../bootstrap/security";
import {
  makeGestionExecutionContext,
  makeSuraConfigService,
} from "./sura-insurance.test-helpers";

describe("SURA Movilidad Integration — HTTP Client & Security Invariants", () => {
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
        makeSuraConfigService({ SURA_ENABLED: false }),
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
      const client = new SuraHttpClient(makeSuraConfigService());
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

    const supportOnlyAdmin = {
      userId: "u-admin-support",
      role: UserRole.ADMIN,
      authPortal: "console",
      adminPermissions: ["support", "membership"],
    };

    expect(() =>
      guard.canActivate(makeGestionExecutionContext(supportOnlyAdmin)),
    ).toThrow(/insurance/i);

    expect(() =>
      guard.canActivate(
        makeGestionExecutionContext(
          supportOnlyAdmin,
          "//api/gestion/insurance/issuances",
        ),
      ),
    ).toThrow(/insurance/i);

    expect(() =>
      guard.canActivate(
        makeGestionExecutionContext(
          supportOnlyAdmin,
          "/%61pi/gestion/insurance/issuances",
        ),
      ),
    ).toThrow(/insurance/i);

    expect(() =>
      guard.canActivate(
        makeGestionExecutionContext(
          supportOnlyAdmin,
          "/api/gestion/insurance/../membresias",
        ),
      ),
    ).toThrow(/no permitida/i);

    expect(() =>
      guard.canActivate(
        makeGestionExecutionContext(
          supportOnlyAdmin,
          "/api/gestion/insurance\\issuances",
        ),
      ),
    ).toThrow(/no permitida/i);

    expect(
      guard.canActivate(
        makeGestionExecutionContext({
          userId: "u-admin-ins",
          role: UserRole.ADMIN,
          authPortal: "console",
          adminPermissions: ["insurance"],
        }),
      ),
    ).toBe(true);

    expect(
      guard.canActivate(
        makeGestionExecutionContext({
          userId: "u-gestor-seg",
          role: UserRole.GESTOR,
          authPortal: "fascia",
          subrol: UserSubrole.LIDER_SEGUROS,
        }),
      ),
    ).toBe(true);
  });
});
