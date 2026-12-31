import { BadRequestException } from "@nestjs/common";
import type { Model } from "mongoose";
import type { UserDocument } from "../users/schemas/user.schema";
import type { VerifikService } from "../verifik/verifik.service";
import type { SecurityAuditService } from "../common/audit/security-audit.service";
import { IdentityVerificationService } from "./identity-verification.service";
import {
  executeUpdateProfileSection,
  getCertifiedOptionalPersonalFields,
} from "../users/users-profile.helper";
import {
  makeIdentityKvCacheMock,
  makeMockIdentityUser,
} from "./identity-verification.test-helpers";

describe("IdentityVerificationService DTO Overlay, Certified Fields & Guards", () => {
  it("overlays declared DTO fields in memory to break KYC deadlock, never persists on mismatch, and audits 503 without burning throttle quota", async () => {
    const auditEvents: Array<Record<string, unknown>> = [];
    const userWithTypo = makeMockIdentityUser({
      profile: {
        "datos-personales": {
          primerNombre: "TYPO",
          primerApellido: "NAME",
        },
      },
    });
    const userModel = {
      findById: () => Promise.resolve(userWithTypo),
      findOne: () => ({ lean: () => Promise.resolve(null) }),
    } as unknown as Model<UserDocument>;

    let mode: "503" | "ok" = "503";
    const verifikService = {
      isConfigured: () => true,
      verifyCedula: () => {
        if (mode === "503") {
          return Promise.resolve({
            ok: false as const,
            reason: "forbidden" as const,
            message: "El servicio de verificación no está disponible.",
            upstreamStatus: 403,
            upstreamCode: "PlanRestricted",
          });
        }
        return Promise.resolve({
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
            verifikId: "vfk-overlay-1",
          },
        });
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

    const auditService = {
      recordEvent: (evt: Record<string, unknown>) => {
        auditEvents.push(evt);
        return Promise.resolve();
      },
    } as unknown as SecurityAuditService;

    const svc = new IdentityVerificationService(
      userModel,
      verifikService,
      makeIdentityKvCacheMock([]),
      undefined,
      auditService,
    );

    for (let i = 0; i < 4; i++) {
      await expect(
        svc.verifyIdentity(userWithTypo._id, {
          documentType: "CC",
          documentNumber: "1020304050",
          primerNombre: "JUAN",
          primerApellido: "PEREZ",
          fechaNacimiento: "1990-01-01",
        }),
      ).rejects.toThrow("El servicio de verificación no está disponible.");
    }
    expect(
      auditEvents.filter(
        (e) => e.eventType === "IDENTITY_VERIFICATION_UPSTREAM_ERROR",
      ),
    ).toHaveLength(4);

    mode = "ok";
    const mismatchRes = await svc.verifyIdentity(userWithTypo._id, {
      documentType: "CC",
      documentNumber: "1020304050",
      primerNombre: "JUAN",
      primerApellido: "PEREZ",
      fechaNacimiento: "1999-12-31",
    });
    expect(mismatchRes.verified).toBe(false);
    expect(mismatchRes.checks).toBeNull();
    expect(userWithTypo.profile["datos-personales"]?.primerNombre).toBe("TYPO");

    const okRes = await svc.verifyIdentity(userWithTypo._id, {
      documentType: "CC",
      documentNumber: "1020304050",
      primerNombre: "JUAN",
      primerApellido: "PEREZ",
      fechaNacimiento: "1990-01-01",
    });
    expect(okRes.verified).toBe(true);
    expect(userWithTypo.identityVerified).toBe(true);
    expect(userWithTypo.profile["datos-personales"]?.primerNombre).toBe("JUAN");
    expect(userWithTypo.profile["datos-personales"]?.fechaNacimiento).toBe(
      "1990-01-01",
    );
    expect(okRes.identityCertifiedFields).toEqual([
      "fechaNacimiento",
      "genero",
    ]);
  });

  it("keeps fechaNacimiento and genero editable when Verifik standard /v2/co/cedula omits them, while locking them when certified", async () => {
    const stdUser = makeMockIdentityUser({
      profile: {
        "datos-personales": {
          tipoDocumento: "Cédula de Ciudadanía",
          numeroDocumento: "1020304050",
          primerNombre: "JUAN",
          primerApellido: "PEREZ",
        },
      },
    });
    const stdModel = {
      findById: () => Promise.resolve(stdUser),
      findOne: () => ({ lean: () => Promise.resolve(null) }),
    } as unknown as Model<UserDocument>;

    const stdVerifik = {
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
            status: null,
            expirationDate: null,
            verifikId: "vfk-std-1",
          },
        }),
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

    const svc = new IdentityVerificationService(
      stdModel,
      stdVerifik,
      makeIdentityKvCacheMock([]),
    );
    const verifyRes = await svc.verifyIdentity(stdUser._id);
    expect(verifyRes.verified).toBe(true);
    expect(verifyRes.identityCertifiedFields).toEqual([]);
    expect(stdUser.completedSections).not.toContain("datos-personales");

    await executeUpdateProfileSection(
      stdModel,
      stdUser._id,
      "datos-personales",
      {
        primerNombre: "FORGED",
        primerApellido: "HACKED",
        numeroDocumento: "9999999999",
        fechaNacimiento: "1992-08-14",
        genero: "Masculino",
        lugarNacimiento: "Bogotá",
      },
    );
    expect(stdUser.profile["datos-personales"]?.primerNombre).toBe("JUAN");
    expect(stdUser.profile["datos-personales"]?.primerApellido).toBe("PEREZ");
    expect(stdUser.profile["datos-personales"]?.numeroDocumento).toBe(
      "1020304050",
    );
    expect(stdUser.profile["datos-personales"]?.fechaNacimiento).toBe(
      "1992-08-14",
    );
    expect(stdUser.profile["datos-personales"]?.genero).toBe("Masculino");
    expect(stdUser.completedSections).toContain("datos-personales");

    await executeUpdateProfileSection(
      stdModel,
      stdUser._id,
      "datos-personales",
      {
        fechaNacimiento: "1992-08-15",
        genero: "Prefiero no decir",
      },
    );
    expect(stdUser.profile["datos-personales"]?.fechaNacimiento).toBe(
      "1992-08-15",
    );
    expect(stdUser.profile["datos-personales"]?.genero).toBe(
      "Prefiero no decir",
    );

    const premUser = makeMockIdentityUser({
      identityVerified: true,
      identityVerification: {
        documentType: "CC",
        documentNumber: "1020304050",
        fullName: "JUAN PEREZ",
        dateOfBirth: "1990-05-15",
        gender: "M",
      },
      profile: {
        "datos-personales": {
          tipoDocumento: "Cédula de Ciudadanía",
          numeroDocumento: "1020304050",
          primerNombre: "JUAN",
          primerApellido: "PEREZ",
          nacionalidad: "Colombiana",
          fechaNacimiento: "1990-05-15",
          genero: "Masculino",
        },
      },
    });
    expect(
      getCertifiedOptionalPersonalFields(
        premUser.identityVerification,
        premUser.profile["datos-personales"],
      ),
    ).toEqual(["fechaNacimiento", "genero"]);

    const premModel = {
      findById: () => Promise.resolve(premUser),
    } as unknown as Model<UserDocument>;
    await executeUpdateProfileSection(
      premModel,
      premUser._id,
      "datos-personales",
      {
        fechaNacimiento: "2001-01-01",
        genero: "Femenino",
      },
    );
    expect(premUser.profile["datos-personales"]?.fechaNacimiento).toBe(
      "1990-05-15",
    );
    expect(premUser.profile["datos-personales"]?.genero).toBe("Masculino");
  });

  it("VFK-09: blocks verifyIdentity before spending Verifik credit when declared names are missing", async () => {
    let verifikCalls = 0;
    const blankNameUser = makeMockIdentityUser({
      profile: {
        "datos-personales": {
          tipoDocumento: "Cédula de Ciudadanía",
          numeroDocumento: "1020304050",
        },
      },
    });
    const userModel = {
      findById: () => Promise.resolve(blankNameUser),
      findOne: () => ({ lean: () => Promise.resolve(null) }),
    } as unknown as Model<UserDocument>;
    const verifikService = {
      isConfigured: () => true,
      verifyCedula: () => {
        verifikCalls++;
        return Promise.resolve({
          ok: false as const,
          reason: "not_found" as const,
          message: "not found",
        });
      },
    } as unknown as VerifikService;

    const svc = new IdentityVerificationService(
      userModel,
      verifikService,
      makeIdentityKvCacheMock([]),
    );
    await expect(svc.verifyIdentity(blankNameUser._id)).rejects.toThrow(
      BadRequestException,
    );
    expect(verifikCalls).toBe(0);
  });
});
