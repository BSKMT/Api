import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
} from "@nestjs/common";
import type { Model } from "mongoose";
import type { UserDocument } from "../users/schemas/user.schema";
import type { VerifikService } from "../verifik/verifik.service";
import type { KvCacheService } from "../kv/kv-cache.service";
import type { SecurityAuditService } from "../common/audit/security-audit.service";
import { IdentityVerificationService } from "./identity-verification.service";
import { extractAndValidateDocument } from "./identity-verification.helpers";
import {
  namesMatch,
  parseOfficialNames,
} from "./identity-verification-matcher";
import { resetIdentityIfDocumentChanged } from "../users/users-official-number.helper";
import {
  executeUpdateProfileSection,
  executeDeleteProfileSection,
  getCertifiedOptionalPersonalFields,
} from "../users/users-profile.helper";
import { buildDocumentAlerts } from "../garage/garage-telemetry.helpers";

interface MockUserDoc {
  _id: string;
  betterAuthId?: string;
  identityVerified: boolean;
  identityVerifiedAt: Date | null;
  identityVerification: Record<string, unknown> | null;
  profile: Record<string, Record<string, unknown>>;
  completedSections: string[];
  profileCompleted: boolean;
  markModified: (field: string) => void;
  save: () => Promise<void>;
}

function makeMockUser(overrides: Partial<MockUserDoc> = {}): MockUserDoc {
  return {
    _id: "507f1f77bcf86cd799439011",
    betterAuthId: "ba-user-1",
    identityVerified: false,
    identityVerifiedAt: null,
    identityVerification: null,
    profile: {
      "datos-personales": {
        tipoDocumento: "Cédula de Ciudadanía",
        numeroDocumento: "1020304050",
        primerNombre: "JUAN",
        primerApellido: "PEREZ",
      },
    },
    completedSections: [],
    profileCompleted: false,
    markModified: () => {},
    save: () => Promise.resolve(),
    ...overrides,
  };
}

function makeKvCacheMock(deletedKeys: string[]): KvCacheService {
  return {
    isAvailable: () => true,
    get: () => Promise.resolve(null),
    set: () => Promise.resolve(),
    delete: (key: string) => {
      deletedKeys.push(key);
      return Promise.resolve();
    },
  } as unknown as KvCacheService;
}

describe("IdentityVerificationService & KYC Security Controls", () => {
  describe("extractAndValidateDocument (Verifik Colombia Document Rules)", () => {
    it("accepts 15-digit PEP, 7/15-digit PPT, and strips non-digits for CE/PPT/PEP", () => {
      const pep = extractAndValidateDocument(
        {},
        {
          documentType: "PEP",
          documentNumber: "12345-67890-12345",
          expeditionDate: "2021-06-15",
        },
      );
      expect(pep).toEqual({
        verifikType: "PEP",
        documentNumber: "123456789012345",
        verifikExpeditionDate: "15/06/2021",
      });

      const ppt = extractAndValidateDocument(
        {},
        {
          documentType: "PPT",
          documentNumber: "000000001234567",
          expeditionDate: "5/4/2023",
        },
      );
      expect(ppt).toEqual({
        verifikType: "PPT",
        documentNumber: "000000001234567",
        verifikExpeditionDate: "05/04/2023",
      });

      const cc = extractAndValidateDocument(
        {},
        { documentType: "CC", documentNumber: "1.020.304.050" },
      );
      expect(cc).toEqual({
        verifikType: "CC",
        documentNumber: "1020304050",
        verifikExpeditionDate: null,
      });
    });

    it("rejects invalid PEP length and missing expeditionDate on foreigner docs", () => {
      expect(() =>
        extractAndValidateDocument(
          {},
          {
            documentType: "PEP",
            documentNumber: "12345678",
            expeditionDate: "2022-01-01",
          },
        ),
      ).toThrow(BadRequestException);

      expect(() =>
        extractAndValidateDocument(
          {},
          { documentType: "CE", documentNumber: "456789" },
        ),
      ).toThrow(BadRequestException);

      // VFK-09: Verifik PPT requires expeditionDate >= 01/03/2021 and < today
      expect(() =>
        extractAndValidateDocument(
          {},
          {
            documentType: "PPT",
            documentNumber: "1234567",
            expeditionDate: "2020-12-31",
          },
        ),
      ).toThrow(BadRequestException);

      expect(() =>
        extractAndValidateDocument(
          {},
          {
            documentType: "CE",
            documentNumber: "456789",
            expeditionDate: "2099-01-01",
          },
        ),
      ).toThrow(BadRequestException);
    });

    it("VFK-04: parseOfficialNames prefers structured firstName/lastName over arrayName heuristics for compound names", () => {
      expect(
        parseOfficialNames({
          firstName: "JUAN CARLOS",
          lastName: "PEREZ",
          arrayName: ["JUAN", "CARLOS", "PEREZ"],
        }),
      ).toEqual({
        primerNombre: "JUAN",
        segundoNombre: "CARLOS",
        primerApellido: "PEREZ",
        segundoApellido: "",
      });

      expect(
        parseOfficialNames({
          firstName: "MARIA DE LOS ANGELES",
          lastName: "GOMEZ LOPEZ",
          arrayName: ["MARIA", "DE", "LOS", "ANGELES", "GOMEZ", "LOPEZ"],
        }),
      ).toEqual({
        primerNombre: "MARIA",
        segundoNombre: "DE LOS ANGELES",
        primerApellido: "GOMEZ",
        segundoApellido: "LOPEZ",
      });

      // Fallback to arrayName when structured fields are absent
      expect(
        parseOfficialNames({
          arrayName: ["ANA", "GOMEZ", "PEREZ"],
        }),
      ).toEqual({
        primerNombre: "ANA",
        segundoNombre: "",
        primerApellido: "GOMEZ",
        segundoApellido: "PEREZ",
      });
    });
  });

  describe("resetIdentityIfDocumentChanged", () => {
    it("revokes identityVerified when alphanumeric prefix changes or number is cleared", () => {
      const user = makeMockUser({
        identityVerified: true,
        identityVerifiedAt: new Date(),
        identityVerification: { documentNumber: "AB12345" },
        profile: {
          "datos-personales": {
            tipoDocumento: "Pasaporte",
            numeroDocumento: "AB12345",
          },
        },
      }) as unknown as UserDocument;

      resetIdentityIfDocumentChanged(user, { numeroDocumento: "CD12345" });
      expect(user.identityVerified).toBe(false);
      expect(user.identityVerification).toBeNull();

      user.identityVerified = true;
      user.identityVerification = {
        documentNumber: "1020304050",
      } as unknown as UserDocument["identityVerification"];
      user.profile = {
        "datos-personales": {
          tipoDocumento: "CC",
          numeroDocumento: "1020304050",
        },
      };
      resetIdentityIfDocumentChanged(user, { numeroDocumento: "" });
      expect(user.identityVerified).toBe(false);
    });
  });

  describe("verifyIdentity (Concurrency Lock, Duplicate Protection, Basic v3 License & Audit)", () => {
    it("blocks parallel in-flight requests for the same user with 429", async () => {
      const user = makeMockUser({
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
        makeKvCacheMock([]),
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
      const user = makeMockUser({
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
        makeKvCacheMock([]),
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
      const user = makeMockUser({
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
        makeKvCacheMock(deletedKeys),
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
      const user = makeMockUser({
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
        makeKvCacheMock([]),
        undefined,
        securityAudit,
      );

      const res = await service.verifyDriverLicense(user._id);
      expect(res.ok).toBe(true);
      expect(res.verified).toBe(true);
      expect(licenseCalls).toEqual([["CC", "1031165404", "Céspedes"]]);
      expect(
        user.profile["documentacion-legal"]?.licenciaConduccionNumero,
      ).toBe("1031165404");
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

    it("blocks forged license writes before RUNT consultation and after DELETE /api/profile (PR.DS-05)", async () => {
      const user = makeMockUser({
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
        executeUpdateProfileSection(
          userModel,
          user._id,
          "documentacion-legal",
          {
            licenciaConduccionCategoria: "A2",
            licenciaConduccionNumero: "FORGED-999",
            licenciaVigencia: "2035-01-01",
            poseeSeguroMoto: "Sí",
          },
        ),
      ).rejects.toThrow(BadRequestException);

      // Once RUNT has been consulted, client cannot overwrite any of the 9 API license
      // fields and saving `poseeSeguroMoto` evaluates completion against merged profile.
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
      expect(
        user.profile["documentacion-legal"]?.licenciaConduccionNumero,
      ).toBe("1031165404");
      expect(user.profile["documentacion-legal"]?.licenciaVigencia).toBe(
        "2030-05-01",
      );
      expect(user.profile["documentacion-legal"]?.licenciaRestricciones).toBe(
        "LENTES",
      );
      expect(user.profile["documentacion-legal"]?.poseeSeguroMoto).toBe("Sí");
      expect(user.completedSections).toContain("documentacion-legal");

      // Deleting `documentacion-legal` preserves server-owned RUNT license fields and
      // clears user-editable fields so forged PUT still cannot overwrite official data
      await executeDeleteProfileSection(
        userModel,
        user._id,
        "documentacion-legal",
      );
      expect(
        user.profile["documentacion-legal"]?.poseeSeguroMoto,
      ).toBeUndefined();
      expect(
        user.profile["documentacion-legal"]?.licenciaConduccionNumero,
      ).toBe("1031165404");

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
      expect(
        user.profile["documentacion-legal"]?.licenciaConduccionNumero,
      ).toBe("1031165404");
      expect(
        user.profile["documentacion-legal"]?.licenciaConduccionCategoria,
      ).toBe("A1");
    });

    it("blocks deleting verified datos-personales, clears RUNT fields when unverified, and prevents NO_REGISTRA stale alert fallback (ID.AM-07 / PR.DS-06)", async () => {
      const user = makeMockUser({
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

      // When identity is NOT yet verified, deleting datos-personales clears RUNT license fields
      user.identityVerified = false;
      await executeDeleteProfileSection(
        userModel,
        user._id,
        "datos-personales",
      );

      expect(user.identityVerified).toBe(false);
      expect(
        user.profile["documentacion-legal"]?.licenciaConduccionNumero,
      ).toBeUndefined();
      expect(
        user.profile["documentacion-legal"]?.licenciaVerificadaRunt,
      ).toBeUndefined();
      expect(user.profile["documentacion-legal"]?.poseeSeguroMoto).toBe("Sí");
      expect(user.completedSections).not.toContain("documentacion-legal");

      // Garage license alert must NEVER fall back to stale moto.licenseExpiryDate
      // (which could belong to a third-party owner) when pilot's RUNT status is NO_REGISTRA.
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
      // Name dictionary stuffing must be rejected; legitimate Colombian partial names still pass
      expect(
        namesMatch(
          "JUAN CARLOS MARIA JOSE LUIS PEREZ GOMEZ RODRIGUEZ",
          "JUAN PEREZ",
        ),
      ).toBe(false);
      expect(namesMatch("JUAN CARLOS", "JUAN CARLOS PEREZ GOMEZ")).toBe(false);
      expect(namesMatch("JUAN PEREZ", "JUAN CARLOS PEREZ GOMEZ")).toBe(true);

      // Missing fechaNacimiento on CC fails verification with checks: null (no PII oracle)
      const userNoDob = makeMockUser();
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
        makeKvCacheMock([]),
      );
      const failRes = await svc.verifyIdentity(userNoDob._id);
      expect(failRes.verified).toBe(false);
      expect(failRes.checks).toBeNull();
      expect(verifikCalls).toBe(1);

      // Already-verified account attempting another document throws ConflictException without querying Verifik
      const verifiedUser = makeMockUser({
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
        makeKvCacheMock([]),
      );
      await expect(
        svcVerified.verifyIdentity(verifiedUser._id, {
          documentType: "CC",
          documentNumber: "9988776655",
        }),
      ).rejects.toThrow(ConflictException);
      expect(verifikCalls).toBe(1);
    });

    it("overlays declared DTO fields in memory to break KYC deadlock, never persists on mismatch, and audits 503 without burning throttle quota", async () => {
      const auditEvents: Array<Record<string, unknown>> = [];
      const userWithTypo = makeMockUser({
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
        makeKvCacheMock([]),
        undefined,
        auditService,
      );

      // 4 consecutive upstream 503s must audit structured metadata and NOT lock out user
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

      // When provider recovers, declared wrong DOB fails with checks: null and does NOT mutate stored profile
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
      expect(userWithTypo.profile["datos-personales"]?.primerNombre).toBe(
        "TYPO",
      );

      // With corrected declared fields matching Verifik, verification succeeds
      const okRes = await svc.verifyIdentity(userWithTypo._id, {
        documentType: "CC",
        documentNumber: "1020304050",
        primerNombre: "JUAN",
        primerApellido: "PEREZ",
        fechaNacimiento: "1990-01-01",
      });
      expect(okRes.verified).toBe(true);
      expect(userWithTypo.identityVerified).toBe(true);
      expect(userWithTypo.profile["datos-personales"]?.primerNombre).toBe(
        "JUAN",
      );
      expect(userWithTypo.profile["datos-personales"]?.fechaNacimiento).toBe(
        "1990-01-01",
      );
      expect(okRes.identityCertifiedFields).toEqual([
        "fechaNacimiento",
        "genero",
      ]);
    });

    it("keeps fechaNacimiento and genero editable when Verifik standard /v2/co/cedula omits them, while locking them when certified", async () => {
      // Standard /v2/co/cedula omits dateOfBirth and gender
      const stdUser = makeMockUser({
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
        makeKvCacheMock([]),
      );
      const verifyRes = await svc.verifyIdentity(stdUser._id);
      expect(verifyRes.verified).toBe(true);
      expect(verifyRes.identityCertifiedFields).toEqual([]);
      expect(stdUser.completedSections).not.toContain("datos-personales");

      // User completes fechaNacimiento and genero manually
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

      // User can STILL correct fechaNacimiento and genero later because Verifik did not certify them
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

      // When Verifik DID certify dateOfBirth & gender, backend locks both against tampering
      const premUser = makeMockUser({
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
          premUser.identityVerification as {
            dateOfBirth?: string | null;
            gender?: string | null;
          },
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
      const blankNameUser = makeMockUser({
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
        makeKvCacheMock([]),
      );
      await expect(svc.verifyIdentity(blankNameUser._id)).rejects.toThrow(
        BadRequestException,
      );
      expect(verifikCalls).toBe(0);
    });
  });
});
