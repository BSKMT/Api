import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
} from "@nestjs/common";
import type { Model } from "mongoose";
import type { UserDocument } from "../users/schemas/user.schema";
import type { VerifikService } from "../verifik/verifik.service";
import { IdentityVerificationService } from "./identity-verification.service";
import { namesMatch } from "./identity-verification-matcher";
import {
  executeUpdateProfileSection,
  executeDeleteProfileSection,
} from "../users/users-profile.helper";
import { buildDocumentAlerts } from "../garage/garage-telemetry.helpers";
import {
  makeIdentityKvCacheMock,
  makeMockIdentityUser,
} from "./identity-verification.test-helpers";

describe("IdentityVerificationService Legal Locks, Deletion & Anti-Stuffing", () => {
  it("blocks forged license writes before RUNT consultation and after DELETE /api/profile (PR.DS-05)", async () => {
    const user = makeMockIdentityUser({
      identityVerified: true,
      profile: {
        "datos-personales": {
          tipoDocumento: "Cédula de Ciudadanía",
          numeroDocumento: "1031165404",
        },
        "documentacion-legal": {},
      },
      completedSections: ["datos-personales"],
    });
    const userModel = {
      findById: () => Promise.resolve(user),
    } as unknown as Model<UserDocument>;

    await expect(
      executeUpdateProfileSection(userModel, user._id, "documentacion-legal", {
        licenciaConduccionCategoria: "A2",
        licenciaConduccionNumero: "FORGED-999",
        licenciaVigencia: "2035-01-01",
        poseeSeguroMoto: "Sí",
      }),
    ).rejects.toThrow(BadRequestException);

    user.profile["documentacion-legal"] = {
      licenciaVerificadaRunt: "true",
      licenciaEstadoRunt: "ACTIVA",
      licenciaVerificadaAt: "2026-11-28T20:00:00.000Z",
      licenciaConduccionCategoria: "A1",
      licenciaConduccionNumero: "1031165404",
      licenciaVigencia: "2030-05-01",
      licenciaRestricciones: "LENTES",
      licenciaOrganismoTransito: "SDM BOGOTA",
      licenciaCategoriasActivas: "A1",
    };

    await executeUpdateProfileSection(
      userModel,
      user._id,
      "documentacion-legal",
      {
        licenciaConduccionCategoria: "A2",
        licenciaConduccionNumero: "FORGED-999",
        licenciaVigencia: "2099-01-01",
        licenciaRestricciones: "NINGUNA",
        poseeSeguroMoto: "Sí",
      },
    );

    expect(
      user.profile["documentacion-legal"]?.licenciaConduccionCategoria,
    ).toBe("A1");
    expect(user.profile["documentacion-legal"]?.licenciaConduccionNumero).toBe(
      "1031165404",
    );
    expect(user.profile["documentacion-legal"]?.licenciaVigencia).toBe(
      "2030-05-01",
    );
    expect(user.profile["documentacion-legal"]?.licenciaRestricciones).toBe(
      "LENTES",
    );
    expect(user.profile["documentacion-legal"]?.poseeSeguroMoto).toBe("Sí");
    expect(user.completedSections).toContain("documentacion-legal");

    await executeDeleteProfileSection(
      userModel,
      user._id,
      "documentacion-legal",
    );
    expect(
      user.profile["documentacion-legal"]?.poseeSeguroMoto,
    ).toBeUndefined();
    expect(user.profile["documentacion-legal"]?.licenciaConduccionNumero).toBe(
      "1031165404",
    );

    await executeUpdateProfileSection(
      userModel,
      user._id,
      "documentacion-legal",
      {
        licenciaConduccionCategoria: "A2",
        licenciaConduccionNumero: "FORGED-999",
        poseeSeguroMoto: "Sí",
      },
    );
    expect(user.profile["documentacion-legal"]?.licenciaConduccionNumero).toBe(
      "1031165404",
    );
    expect(
      user.profile["documentacion-legal"]?.licenciaConduccionCategoria,
    ).toBe("A1");
  });

  it("blocks deleting verified datos-personales, clears RUNT fields when unverified, and prevents NO_REGISTRA stale alert fallback (ID.AM-07 / PR.DS-06)", async () => {
    const user = makeMockIdentityUser({
      identityVerified: true,
      completedSections: ["datos-personales", "documentacion-legal"],
      profile: {
        "datos-personales": {
          tipoDocumento: "Cédula de Ciudadanía",
          numeroDocumento: "1031165404",
        },
        "documentacion-legal": {
          licenciaVerificadaRunt: "true",
          licenciaEstadoRunt: "ACTIVA",
          licenciaVerificadaAt: "2026-11-28T20:00:00.000Z",
          licenciaConduccionCategoria: "A2",
          licenciaConduccionNumero: "1031165404",
          licenciaVigencia: "2031-08-20",
          licenciaRestricciones: "Ninguna",
          licenciaOrganismoTransito: "SDM",
          licenciaCategoriasActivas: "A2",
          poseeSeguroMoto: "Sí",
        },
      },
    });
    const userModel = {
      findById: () => Promise.resolve(user),
    } as unknown as Model<UserDocument>;

    await expect(
      executeDeleteProfileSection(userModel, user._id, "datos-personales"),
    ).rejects.toThrow(ForbiddenException);

    user.identityVerified = false;
    await executeDeleteProfileSection(userModel, user._id, "datos-personales");

    expect(user.identityVerified).toBe(false);
    expect(
      user.profile["documentacion-legal"]?.licenciaConduccionNumero,
    ).toBeUndefined();
    expect(
      user.profile["documentacion-legal"]?.licenciaVerificadaRunt,
    ).toBeUndefined();
    expect(user.profile["documentacion-legal"]?.poseeSeguroMoto).toBe("Sí");
    expect(user.completedSections).not.toContain("documentacion-legal");

    const alerts = buildDocumentAlerts(
      { licenseExpiryDate: "2030-11-10T00:00:00.000Z" },
      {
        licenciaEstadoRunt: "NO_REGISTRA",
        licenciaVerificadaRunt: "false",
        licenciaVigencia: "",
      },
    );
    const licAlert = alerts.find((a) => a.id === "license");
    expect(licAlert?.expiryDate).toBeNull();
    expect(licAlert?.daysRemaining).toBeNull();
    expect(licAlert?.runtStatus).toBe("NO_REGISTRA");
  });

  it("CRIT-01: blocks name stuffing, requires declaredDob for CC, omits checks on failure, and blocks re-verifying another document", async () => {
    expect(
      namesMatch(
        "JUAN CARLOS MARIA JOSE LUIS PEREZ GOMEZ RODRIGUEZ",
        "JUAN PEREZ",
      ),
    ).toBe(false);
    expect(namesMatch("JUAN CARLOS", "JUAN CARLOS PEREZ GOMEZ")).toBe(false);
    expect(namesMatch("JUAN PEREZ", "JUAN CARLOS PEREZ GOMEZ")).toBe(true);

    const userNoDob = makeMockIdentityUser();
    let verifikCalls = 0;
    const userModelNoDob = {
      findById: () => Promise.resolve(userNoDob),
      findOne: () => ({ lean: () => Promise.resolve(null) }),
    } as unknown as Model<UserDocument>;
    const verifikService = {
      isConfigured: () => true,
      verifyCedula: () => {
        verifikCalls++;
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
            verifikId: "vfk-dob-1",
          },
        });
      },
    } as unknown as VerifikService;

    const svc = new IdentityVerificationService(
      userModelNoDob,
      verifikService,
      makeIdentityKvCacheMock([]),
    );
    const failRes = await svc.verifyIdentity(userNoDob._id);
    expect(failRes.verified).toBe(false);
    expect(failRes.checks).toBeNull();
    expect(verifikCalls).toBe(1);

    const verifiedUser = makeMockIdentityUser({
      identityVerified: true,
      identityVerification: {
        documentType: "CC",
        documentNumber: "1020304050",
        fullName: "JUAN PEREZ",
      },
    });
    const verifiedModel = {
      findById: () => Promise.resolve(verifiedUser),
      findOne: () => ({ lean: () => Promise.resolve(null) }),
    } as unknown as Model<UserDocument>;
    const svcVerified = new IdentityVerificationService(
      verifiedModel,
      verifikService,
      makeIdentityKvCacheMock([]),
    );
    await expect(
      svcVerified.verifyIdentity(verifiedUser._id, {
        documentType: "CC",
        documentNumber: "9988776655",
      }),
    ).rejects.toThrow(ConflictException);
    expect(verifikCalls).toBe(1);
  });
});
