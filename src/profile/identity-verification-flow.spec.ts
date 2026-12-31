import { BadRequestException, HttpException } from "@nestjs/common";
import type { Model } from "mongoose";
import type { UserDocument } from "../users/schemas/user.schema";
import type { VerifikService } from "../verifik/verifik.service";
import type { SecurityAuditService } from "../common/audit/security-audit.service";
import { IdentityVerificationService } from "./identity-verification.service";
import {
  makeIdentityKvCacheMock,
  makeMockIdentityUser,
} from "./identity-verification.test-helpers";

describe("IdentityVerificationService Concurrency, Duplicate & License Verification", () => {
  it("blocks parallel in-flight requests for the same user with 429", async () => {
    const user = makeMockIdentityUser({
      profile: {
        "datos-personales": {
          tipoDocumento: "Cédula de Ciudadanía",
          numeroDocumento: "1020304050",
          primerNombre: "JUAN",
          primerApellido: "PEREZ",
          fechaNacimiento: "1990-01-01",
        },
      },
    });
    let releaseVerifik!: () => void;
    const verifikGate = new Promise<void>((resolve) => {
      releaseVerifik = resolve;
    });
    let verifikCalls = 0;

    const userModel = {
      findById: () => Promise.resolve(user),
      findOne: () => ({ lean: () => Promise.resolve(null) }),
    } as unknown as Model<UserDocument>;

    const verifikService = {
      isConfigured: () => true,
      verifyCedula: async () => {
        verifikCalls++;
        await verifikGate;
        return {
          ok: true as const,
          record: {
            documentType: "CC",
            documentNumber: "1020304050",
            fullName: "JUAN PEREZ",
            firstName: "JUAN",
            lastName: "PEREZ",
            arrayName: ["JUAN", "PEREZ"],
            dateOfBirth: "1990-01-01",
            gender: "M",
            status: "VIGENTE",
            expirationDate: null,
            verifikId: "vfk-lock-1",
          },
        };
      },
      getDriverLicense: () =>
        Promise.resolve({
          documentNumber: "1020304050",
          documentType: "CC",
          status: "NO_REGISTRA" as const,
          categories: [],
          expeditionDate: null,
          expiryDate: null,
        }),
    } as unknown as VerifikService;

    const service = new IdentityVerificationService(
      userModel,
      verifikService,
      makeIdentityKvCacheMock([]),
    );

    const first = service.verifyIdentity(user._id);
    await new Promise((r) => setTimeout(r, 10));
    await expect(service.verifyIdentity(user._id)).rejects.toThrow(
      HttpException,
    );

    releaseVerifik();
    const firstResult = await first;
    expect(firstResult.verified).toBe(true);
    expect(verifikCalls).toBe(1);
  });

  it("handles MongoDB code 11000 duplicate race condition and records masked audit event", async () => {
    const auditEvents: Array<Record<string, unknown>> = [];
    const user = makeMockIdentityUser({
      save: () => {
        const dupErr = Object.assign(new Error("E11000 duplicate key"), {
          code: 11000,
        });
        return Promise.reject(dupErr);
      },
    });

    const userModel = {
      findById: () => Promise.resolve(user),
      findOne: () => ({ lean: () => Promise.resolve(null) }),
    } as unknown as Model<UserDocument>;

    const verifikService = {
      isConfigured: () => true,
      verifyCedula: () =>
        Promise.resolve({
          ok: true as const,
          record: {
            documentType: "CC",
            documentNumber: "1020304050",
            fullName: "JUAN PEREZ",
            firstName: "JUAN",
            lastName: "PEREZ",
            arrayName: ["JUAN", "PEREZ"],
            dateOfBirth: null,
            gender: null,
            status: "VIGENTE",
            expirationDate: null,
            verifikId: "vfk-dup-1",
          },
        }),
      getDriverLicense: () =>
        Promise.resolve({
          documentNumber: "1020304050",
          documentType: "CC",
          status: "DESCONOCIDO" as const,
          categories: [],
          expeditionDate: null,
          expiryDate: null,
        }),
    } as unknown as VerifikService;

    const auditService = {
      recordEvent: (evt: Record<string, unknown>) => {
        auditEvents.push(evt);
        return Promise.resolve();
      },
    } as unknown as SecurityAuditService;

    const service = new IdentityVerificationService(
      userModel,
      verifikService,
      makeIdentityKvCacheMock([]),
      undefined,
      auditService,
    );

    await expect(service.verifyIdentity(user._id)).rejects.toThrow(
      BadRequestException,
    );
    expect(auditEvents).toHaveLength(1);
    expect(auditEvents[0]?.eventType).toBe(
      "IDENTITY_VERIFICATION_DUPLICATE_BLOCKED",
    );
    expect(JSON.stringify(auditEvents[0])).not.toContain("1020304050");
  });

  it("forwards primerApellido to getDriverLicense, invalidates user:ba cache, and audits success", async () => {
    const deletedKeys: string[] = [];
    const licenseCalls: Array<unknown[]> = [];
    const auditEvents: Array<Record<string, unknown>> = [];
    const user = makeMockIdentityUser({
      profile: {
        "datos-personales": {
          tipoDocumento: "Cédula de Ciudadanía",
          numeroDocumento: "1020304050",
          primerNombre: "JUAN",
          primerApellido: "PEREZ",
          fechaNacimiento: "1990-05-10",
        },
      },
    });

    const userModel = {
      findById: () => Promise.resolve(user),
      findOne: () => ({ lean: () => Promise.resolve(null) }),
    } as unknown as Model<UserDocument>;

    const verifikService = {
      isConfigured: () => true,
      verifyCedula: () =>
        Promise.resolve({
          ok: true as const,
          record: {
            documentType: "CC",
            documentNumber: "1020304050",
            fullName: "JUAN CARLOS PEREZ GOMEZ",
            firstName: "JUAN CARLOS",
            lastName: "PEREZ GOMEZ",
            arrayName: ["JUAN", "CARLOS", "PEREZ", "GOMEZ"],
            dateOfBirth: "1990-05-10",
            gender: "HOMBRE",
            status: "VIGENTE",
            expirationDate: null,
            verifikId: "vfk-ok-1",
          },
        }),
      getDriverLicense: (...args: unknown[]) => {
        licenseCalls.push(args);
        return Promise.resolve({
          documentNumber: "1020304050",
          documentType: "CC",
          status: "ACTIVA" as const,
          categories: [
            { category: "A2", validUntil: "2030-05-10", status: "ACTIVA" },
          ],
          expeditionDate: "2020-05-10",
          expiryDate: "2030-05-10",
        });
      },
    } as unknown as VerifikService;

    const auditService = {
      recordEvent: (evt: Record<string, unknown>) => {
        auditEvents.push(evt);
        return Promise.resolve();
      },
    } as unknown as SecurityAuditService;

    const service = new IdentityVerificationService(
      userModel,
      verifikService,
      makeIdentityKvCacheMock(deletedKeys),
      undefined,
      auditService,
    );

    const res = await service.verifyIdentity(user._id);
    expect(res.verified).toBe(true);
    expect(licenseCalls).toEqual([["CC", "1020304050", "PEREZ"]]);
    expect(deletedKeys).toContain("user:ba:ba-user-1");
    expect(auditEvents[0]?.eventType).toBe("IDENTITY_VERIFICATION_SUCCESS");
    expect(
      user.profile["documentacion-legal"]?.licenciaConduccionCategoria,
    ).toBe("A2");
    expect(user.profile["documentacion-legal"]?.licenciaVerificadaRunt).toBe(
      "true",
    );
  });

  it("verifyDriverLicense queries strictly the authenticated user KYC doc and locks official fields", async () => {
    const licenseCalls: Array<unknown[]> = [];
    const user = makeMockIdentityUser({
      identityVerified: true,
      identityVerifiedAt: new Date(),
      identityVerification: {
        documentType: "CC",
        documentNumber: "1031165404",
        lastName: "CESPEDES ROJAS",
      },
      profile: {
        "datos-personales": {
          tipoDocumento: "Cédula de Ciudadanía",
          numeroDocumento: "1031165404",
          primerNombre: "CARLOS",
          primerApellido: "Céspedes",
        },
        motocicleta: {
          placaMoto: "SBQ88F",
          documentoPropietario: "80720995",
          tipoDocumentoPropietario: "Cédula de Ciudadanía",
        },
      },
    });

    const userModel = {
      findById: () => Promise.resolve(user),
    } as unknown as Model<UserDocument>;

    const verifikService = {
      isConfigured: () => true,
      getDriverLicense: (...args: unknown[]) => {
        licenseCalls.push(args);
        return Promise.resolve({
          documentNumber: "1031165404",
          documentType: "CC",
          status: "ACTIVA" as const,
          primaryCategory: "A2",
          activeCategories: ["A2", "B1"],
          licenceNumber: "1031165404",
          authority: "SECRETARIA DISTRITAL DE MOVILIDAD DE BOGOTA",
          restrictions: "CONDUCIR CON LENTES",
          categories: [
            {
              category: "A2",
              validUntil: "2031-08-20",
              expeditionDate: "2021-08-20",
              status: "ACTIVA",
              licenceNumber: "1031165404",
              authority: "SECRETARIA DISTRITAL DE MOVILIDAD DE BOGOTA",
              restrictions: "CONDUCIR CON LENTES",
            },
          ],
          expeditionDate: "2021-08-20",
          expiryDate: "2031-08-20",
        });
      },
    } as unknown as VerifikService;

    const auditEvents: Array<Record<string, unknown>> = [];
    const securityAudit = {
      recordEvent: (evt: Record<string, unknown>) => {
        auditEvents.push(evt);
        return Promise.resolve();
      },
    } as unknown as SecurityAuditService;

    const service = new IdentityVerificationService(
      userModel,
      verifikService,
      makeIdentityKvCacheMock([]),
      undefined,
      securityAudit,
    );

    const res = await service.verifyDriverLicense(user._id);
    expect(res.ok).toBe(true);
    expect(res.verified).toBe(true);
    expect(licenseCalls).toEqual([["CC", "1031165404", "Céspedes"]]);
    expect(user.profile["documentacion-legal"]?.licenciaConduccionNumero).toBe(
      "1031165404",
    );
    expect(
      user.profile["documentacion-legal"]?.licenciaConduccionCategoria,
    ).toBe("A2");
    expect(user.profile["documentacion-legal"]?.licenciaVigencia).toBe(
      "2031-08-20",
    );
    expect(user.profile["documentacion-legal"]?.licenciaRestricciones).toBe(
      "CONDUCIR CON LENTES",
    );
    expect(user.profile["documentacion-legal"]?.licenciaVerificadaRunt).toBe(
      "true",
    );
    expect(auditEvents).toHaveLength(1);
    expect(auditEvents[0]?.eventType).toBe(
      "DRIVER_LICENSE_VERIFICATION_SUCCESS",
    );
    expect(auditEvents[0]?.path).toBe("/api/profile/driver-license/verify");
  });
});
