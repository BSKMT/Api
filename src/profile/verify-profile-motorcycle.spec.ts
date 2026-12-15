import { validate } from "class-validator";
import { plainToInstance } from "class-transformer";
import {
  BadRequestException,
  ServiceUnavailableException,
} from "@nestjs/common";
import type { Model } from "mongoose";
import { VerifyProfileMotorcycleDto } from "./dto/verify-profile-motorcycle.dto";
import { CreateMotorcycleDto } from "../garage/dto/create-motorcycle.dto";
import { UpdateMotorcycleDto } from "../garage/dto/update-motorcycle.dto";
import { VerifyRuntDto } from "../garage/dto/verify-runt.dto";
import { GarageService } from "../garage/garage.service";
import { executeUpdateProfileSection } from "../users/users-profile.helper";
import type { UserDocument } from "../users/schemas/user.schema";
import type { GarageMotorcycleDocument } from "../garage/schemas/garage-motorcycle.schema";
import type { VerifikService } from "../verifik/verifik.service";
import type { KvCacheService } from "../kv/kv-cache.service";
import type { UsersService } from "../users/users.service";

describe("VerifyProfileMotorcycle & Profile Verifik Integration Suite", () => {
  describe("DTO validation (documentType length & plate/document sanitization)", () => {
    it("accepts both Verifik codes (CC/CE/PA/NIT) and full Spanish labels without <=10 char failure", async () => {
      for (const documentType of [
        "CC",
        "CE",
        "PA",
        "NIT",
        "Cédula de Ciudadanía",
        "Cédula de Extranjería",
        "Pasaporte",
      ]) {
        const dto = plainToInstance(VerifyProfileMotorcycleDto, {
          plate: "ABC12D",
          documentNumber: "1020304050",
          documentType,
        });
        const errors = await validate(dto);
        expect(errors).toHaveLength(0);
      }
    });

    it("accepts full Spanish labels in CreateMotorcycleDto, UpdateMotorcycleDto, and VerifyRuntDto", async () => {
      const createDto = plainToInstance(CreateMotorcycleDto, {
        brand: "Honda",
        modelLine: "CB160F",
        year: 2023,
        displacementCc: 162,
        plate: "ABC12D",
        runtDocumentType: "Cédula de Ciudadanía",
        runtDocumentHolder: "1020304050",
      });
      expect(await validate(createDto)).toHaveLength(0);

      const updateDto = plainToInstance(UpdateMotorcycleDto, {
        runtDocumentType: "Cédula de Extranjería",
      });
      expect(await validate(updateDto)).toHaveLength(0);

      const verifyRuntDto = plainToInstance(VerifyRuntDto, {
        documentType: "Cédula de Ciudadanía",
        documentNumber: "1020304050",
      });
      expect(await validate(verifyRuntDto)).toHaveLength(0);
    });

    it("rejects plates or document numbers with disallowed injection characters", async () => {
      const badPlate = plainToInstance(VerifyProfileMotorcycleDto, {
        plate: "ABC$12",
        documentType: "CC",
      });
      const plateErrors = await validate(badPlate);
      expect(plateErrors.some((e) => e.property === "plate")).toBe(true);

      const badDoc = plainToInstance(VerifyProfileMotorcycleDto, {
        plate: "ABC12D",
        documentNumber: "102030;DROP",
        documentType: "CC",
      });
      const docErrors = await validate(badDoc);
      expect(docErrors.some((e) => e.property === "documentNumber")).toBe(true);
    });
  });

  describe("GarageService.verifyAndSyncProfileMotorcycle", () => {
    function buildGarageService(options: {
      user: Record<string, unknown>;
      verifik: Partial<VerifikService>;
    }) {
      let savedMotoProfile: Record<string, unknown> | null = null;
      let savedGarageMoto: Record<string, unknown> | null = null;

      class FakeMotoModel {
        [key: string]: unknown;
        constructor(init: Record<string, unknown>) {
          Object.assign(this, init);
        }
        save() {
          savedGarageMoto = { ...this };
          return Promise.resolve(this);
        }
        static updateMany() {
          return Promise.resolve({ modifiedCount: 0 });
        }
        static findOne() {
          return Promise.resolve(null);
        }
      }

      const usersService = {
        findById: () => Promise.resolve(options.user),
        saveProfileMotorcycleSection: (
          _uid: string,
          motoProfile: Record<string, unknown>,
        ) => {
          savedMotoProfile = motoProfile;
          return Promise.resolve({
            profile: {
              ...(options.user.profile as Record<string, unknown>),
              motocicleta: motoProfile,
            },
            completedSections: ["datos-personales", "motocicleta"],
            profileCompleted: false,
          });
        },
      } as unknown as UsersService;

      const kvCache = {
        isAvailable: () => false,
      } as unknown as KvCacheService;

      const service = new GarageService(
        FakeMotoModel as unknown as Model<GarageMotorcycleDocument>,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        usersService,
        options.verifik as VerifikService,
        kvCache,
      );

      return {
        service,
        getSavedMotoProfile: () => savedMotoProfile,
        getSavedGarageMoto: () => savedGarageMoto,
      };
    }

    const sampleRuntRecord = {
      plate: "SBQ88F",
      brand: "HONDA",
      modelLine: "CB160F",
      year: 2022,
      displacementCc: 162,
      color: "NEGRO",
      serviceType: "PARTICULAR",
      classType: "MOTOCICLETA",
      engineNumber: "ENG123",
      vinOrChassis: "VIN123",
      soat: {
        status: "VIGENTE",
        policyNumber: "POL1",
        insuranceCompany: "SURA",
        startDate: "2026-05-22",
        expiryDate: "2027-05-22",
      },
      rtm: {
        status: "VIGENTE",
        certificateNumber: "RTM1",
        cdaName: "CDA NORTE",
        expeditionDate: "2026-06-05",
        expiryDate: "2027-06-05",
      },
      verifikId: "vfk-moto-1",
    };

    it("defaults to authenticated user KYC document when dto.documentNumber is omitted and marks ownershipVerified=true", async () => {
      const verifyRuntCalls: Array<unknown[]> = [];
      const { service, getSavedMotoProfile, getSavedGarageMoto } =
        buildGarageService({
          user: {
            _id: "u1",
            identityVerified: true,
            identityVerification: {
              documentType: "CC",
              documentNumber: "1031165404",
            },
            profile: {
              motocicleta: {
                tipoDocumentoPropietario: "Cédula de Ciudadanía",
                tipoMoto: "Adventure / Dual Sport",
              },
            },
          },
          verifik: {
            verifyRuntVehicle: (...args: unknown[]) => {
              verifyRuntCalls.push(args);
              return Promise.resolve({
                ok: true as const,
                ownershipVerified: true,
                record: sampleRuntRecord,
              });
            },
          },
        });

      const res = await service.verifyAndSyncProfileMotorcycle("u1", {
        plate: "sbq-88f",
        documentType: "Cédula de Ciudadanía",
      });

      expect(res.ok).toBe(true);
      expect(res.runtVerified).toBe(true);
      expect(res.ownershipVerified).toBe(true);
      expect(verifyRuntCalls).toEqual([["CC", "1031165404", "SBQ88F"]]);

      const savedProfile = getSavedMotoProfile();
      expect(savedProfile?.tipoDocumentoPropietario).toBe(
        "Cédula de Ciudadanía",
      );
      expect(savedProfile?.tipoMoto).toBe("Adventure / Dual Sport");
      expect(savedProfile?.verificadaRunt).toBe("true");
      expect(savedProfile?.estadoRunt).toBe("ACTIVO");
      expect(savedProfile?.soatVigencia).toBe("2027-05-22");
      expect(savedProfile?.tecnomecanicaVigencia).toBe("2027-06-05");

      const garageMoto = getSavedGarageMoto();
      expect(garageMoto?.runtDocumentType).toBe("CC");
      expect(garageMoto?.runtDocumentHolder).toBe("1031165404");
      expect(garageMoto?.isRuntVerified).toBe(true);
    });

    it("queries Verifik with explicit Licencia de Tránsito owner document and keeps ownershipVerified=false when different from KYC (H-03)", async () => {
      const verifyRuntCalls: Array<unknown[]> = [];
      const plateOnlyCalls: string[] = [];
      const { service, getSavedMotoProfile, getSavedGarageMoto } =
        buildGarageService({
          user: {
            _id: "u-third-party",
            identityVerified: true,
            identityVerification: {
              documentType: "CC",
              documentNumber: "1031165404",
            },
            profile: {
              motocicleta: {
                tipoMoto: "Naked",
              },
            },
          },
          verifik: {
            verifyRuntVehicle: (...args: unknown[]) => {
              verifyRuntCalls.push(args);
              return Promise.resolve({
                ok: true as const,
                ownershipVerified: true,
                record: sampleRuntRecord,
              });
            },
            verifyRuntVehicleByPlate: (plate: string) => {
              plateOnlyCalls.push(plate);
              return Promise.resolve({
                ok: false as const,
                reason: "forbidden" as const,
                message: "El servicio de verificación no está disponible.",
              });
            },
          },
        });

      const res = await service.verifyAndSyncProfileMotorcycle(
        "u-third-party",
        {
          plate: "SBQ88F",
          documentType: "Cédula de Ciudadanía",
          documentNumber: "52.123.456",
        },
      );

      expect(res.ok).toBe(true);
      expect(res.runtVerified).toBe(true);
      // H-03: Third-party Licencia de Tránsito must NEVER assert KYC ownership match
      expect(res.ownershipVerified).toBe(false);
      // Queries /v2/co/runt/vehicle-by-plate directly with the Licencia de Tránsito owner doc
      expect(verifyRuntCalls).toEqual([["CC", "52123456", "SBQ88F"]]);
      // Zero fallback calls to forbidden /v2/co/runt/vehicle-by-plate-only
      expect(plateOnlyCalls).toHaveLength(0);

      const savedProfile = getSavedMotoProfile();
      expect(savedProfile?.documentoPropietario).toBe("52123456");
      expect(savedProfile?.tipoDocumentoPropietario).toBe(
        "Cédula de Ciudadanía",
      );
      expect(savedProfile?.verificadaRunt).toBe("true");
      expect(savedProfile?.estadoRunt).toBe("TITULAR_TERCERO");

      const garageMoto = getSavedGarageMoto();
      expect(garageMoto?.isRuntVerified).toBe(true);
      expect(garageMoto?.runtDocumentHolder).toBe("52123456");
      expect(garageMoto?.runtDocumentType).toBe("CC");
    });

    it("preserves primary 404 NotFound error instead of overwriting with 403 forbidden from plate-only fallback", async () => {
      const { service } = buildGarageService({
        user: {
          _id: "u-404-403",
          identityVerified: true,
          identityVerification: {
            documentType: "CC",
            documentNumber: "1031165404",
          },
          profile: {},
        },
        verifik: {
          verifyRuntVehicle: () =>
            Promise.resolve({
              ok: false as const,
              reason: "not_found" as const,
              message:
                "No encontramos registros en el RUNT para la placa y el documento consultados. Verifica que la placa y el documento del propietario coincidan exactamente con la Licencia de Tránsito.",
            }),
          verifyRuntVehicleByPlate: () =>
            Promise.resolve({
              ok: false as const,
              reason: "forbidden" as const,
              message: "El servicio de verificación no está disponible.",
            }),
        },
      });

      await expect(
        service.verifyAndSyncProfileMotorcycle("u-404-403", {
          plate: "SBQ88F",
          documentType: "CC",
          documentNumber: "1031165404",
        }),
      ).rejects.toThrow("Licencia de Tránsito");
    });

    it("guides PPT KYC users to enter Licencia de Tránsito owner doc when plate-only returns 403", async () => {
      const { service } = buildGarageService({
        user: {
          _id: "u-ppt-403",
          identityVerified: true,
          identityVerification: {
            documentType: "PPT",
            documentNumber: "2081381",
          },
          profile: {},
        },
        verifik: {
          verifyRuntVehicleByPlate: () =>
            Promise.resolve({
              ok: false as const,
              reason: "forbidden" as const,
              message: "El servicio de verificación no está disponible.",
            }),
        },
      });

      await expect(
        service.verifyAndSyncProfileMotorcycle("u-ppt-403", {
          plate: "XYZ99G",
        }),
      ).rejects.toThrow("CC, CE, PA o NIT");
    });

    it("allows lookupVehicleByPlate with optional Licencia de Tránsito owner doc and preserves 404 over 403", async () => {
      const verifyRuntCalls: Array<unknown[]> = [];
      const { service } = buildGarageService({
        user: {
          _id: "u-lookup",
          identityVerified: true,
          identityVerification: {
            documentType: "CC",
            documentNumber: "1031165404",
          },
          profile: {},
        },
        verifik: {
          verifyRuntVehicle: (...args: unknown[]) => {
            verifyRuntCalls.push(args);
            return Promise.resolve({
              ok: true as const,
              ownershipVerified: true,
              record: sampleRuntRecord,
            });
          },
        },
      });

      const rec = await service.lookupVehicleByPlate("u-lookup", "SBQ88F", {
        documentType: "NIT",
        documentNumber: "900.123.456",
      });
      expect(rec.plate).toBe("SBQ88F");
      expect(verifyRuntCalls).toEqual([["NIT", "900123456", "SBQ88F"]]);

      const { service: fallbackSvc } = buildGarageService({
        user: {
          _id: "u-lookup-404",
          identityVerified: true,
          identityVerification: {
            documentType: "CC",
            documentNumber: "1031165404",
          },
          profile: {},
        },
        verifik: {
          verifyRuntVehicle: () =>
            Promise.resolve({
              ok: false as const,
              reason: "not_found" as const,
              message:
                "No encontramos registros en el RUNT para la placa y el documento consultados. Verifica que la placa y el documento del propietario coincidan exactamente con la Licencia de Tránsito.",
            }),
          verifyRuntVehicleByPlate: () =>
            Promise.resolve({
              ok: false as const,
              reason: "forbidden" as const,
              message: "El servicio de verificación no está disponible.",
            }),
        },
      });
      await expect(
        fallbackSvc.lookupVehicleByPlate("u-lookup-404", "SBQ88F"),
      ).rejects.toThrow("Licencia de Tránsito");
    });

    it("rejects explicit unsupported owner docType or short docNumber before calling Verifik", async () => {
      const verifyRuntCalls: Array<unknown[]> = [];
      const { service } = buildGarageService({
        user: {
          _id: "u-bad-owner",
          identityVerified: true,
          identityVerification: {
            documentType: "CC",
            documentNumber: "1031165404",
          },
          profile: {},
        },
        verifik: {
          verifyRuntVehicle: (...args: unknown[]) => {
            verifyRuntCalls.push(args);
            return Promise.resolve({
              ok: false as const,
              reason: "invalid_input" as const,
              message: "Invalid",
            });
          },
        },
      });

      await expect(
        service.verifyAndSyncProfileMotorcycle("u-bad-owner", {
          plate: "SBQ88F",
          documentType: "PPT",
          documentNumber: "1234567",
        }),
      ).rejects.toThrow(BadRequestException);

      await expect(
        service.verifyAndSyncProfileMotorcycle("u-bad-owner", {
          plate: "SBQ88F",
          documentType: "CC",
          documentNumber: "12",
        }),
      ).rejects.toThrow(BadRequestException);

      expect(verifyRuntCalls).toHaveLength(0);
    });

    it("falls back directly to plate-only when user KYC document is PPT (unsupported by RUNT vehicle endpoints)", async () => {
      const ownerCalls: unknown[] = [];
      const plateOnlyCalls: string[] = [];

      const { service } = buildGarageService({
        user: {
          _id: "u-ppt",
          identityVerified: true,
          identityVerification: {
            documentType: "PPT",
            documentNumber: "2081381",
          },
          profile: {},
        },
        verifik: {
          verifyRuntVehicle: (...args: unknown[]) => {
            ownerCalls.push(args);
            return Promise.resolve({
              ok: false as const,
              reason: "invalid_input" as const,
              message: "Unsupported",
            });
          },
          verifyRuntVehicleByPlate: (plate: string) => {
            plateOnlyCalls.push(plate);
            return Promise.resolve({
              ok: true as const,
              ownershipVerified: false,
              record: {
                plate,
                brand: "YAMAHA",
                modelLine: "NMAX",
                year: 2024,
                displacementCc: 155,
                color: "GRIS",
                serviceType: "PARTICULAR",
                classType: "MOTOCICLETA",
                engineNumber: null,
                vinOrChassis: null,
                soat: null,
                rtm: null,
                verifikId: "vfk-ppt-1",
              },
            });
          },
        },
      });

      const res = await service.verifyAndSyncProfileMotorcycle("u-ppt", {
        plate: "XYZ99G",
      });
      expect(res.ok).toBe(true);
      expect(res.ownershipVerified).toBe(false);
      expect(ownerCalls).toHaveLength(0);
      expect(plateOnlyCalls).toEqual(["XYZ99G"]);
    });

    it("rejects plates outside Verifik 5-9 alphanumeric rule before calling Verifik", async () => {
      const calls: unknown[] = [];
      const { service } = buildGarageService({
        user: { _id: "u1", identityVerified: true, profile: {} },
        verifik: {
          verifyRuntVehicle: (...args: unknown[]) => {
            calls.push(args);
            return Promise.resolve({
              ok: false as const,
              reason: "not_found" as const,
              message: "Not found",
            });
          },
        },
      });

      await expect(
        service.verifyAndSyncProfileMotorcycle("u1", { plate: "AB1" }),
      ).rejects.toThrow(BadRequestException);
      expect(calls).toHaveLength(0);
    });

    it("does not make a redundant plate-only call when Verifik returns unauthorized (401/403), throws 503, and does not burn throttle", async () => {
      const plateOnlyCalls: string[] = [];
      const { service } = buildGarageService({
        user: {
          _id: "u-unauth",
          identityVerified: true,
          identityVerification: {
            documentType: "CC",
            documentNumber: "1031165404",
          },
          profile: {},
        },
        verifik: {
          verifyRuntVehicle: () =>
            Promise.resolve({
              ok: false as const,
              reason: "unauthorized" as const,
              message: "El servicio de verificación no está disponible.",
              upstreamStatus: 401,
              upstreamCode: "jwt_expired",
            }),
          verifyRuntVehicleByPlate: (plate: string) => {
            plateOnlyCalls.push(plate);
            return Promise.resolve({
              ok: false as const,
              reason: "unauthorized" as const,
              message: "El servicio de verificación no está disponible.",
            });
          },
        },
      });

      // 4 consecutive upstream 503 failures must NOT lock out the user with 429
      for (let i = 0; i < 4; i++) {
        await expect(
          service.verifyAndSyncProfileMotorcycle("u-unauth", {
            plate: "SBQ88F",
          }),
        ).rejects.toThrow(ServiceUnavailableException);
      }
      expect(plateOnlyCalls).toHaveLength(0);
    });
  });

  describe("executeUpdateProfileSection (motocicleta RUNT verification preservation & ID.RA-01 revocation)", () => {
    function makeEditableUser(existingMoto: Record<string, unknown>) {
      return {
        _id: "u-edit",
        identityVerified: true,
        profileCompleted: false,
        completedSections: ["motocicleta"],
        profile: {
          motocicleta: existingMoto,
        },
        markModified: () => {},
        save() {
          return Promise.resolve(this);
        },
      };
    }

    it("preserves server-owned verificadaRunt/verificadaAt/estadoRunt when saving editable fields for the same plate", async () => {
      const mockUser = makeEditableUser({
        placaMoto: "SBQ88F",
        marcaMoto: "HONDA",
        lineaMoto: "CB160F",
        anioMoto: "2022",
        cilindraje: "162",
        tipoMoto: "Naked",
        verificadaRunt: "true",
        verificadaAt: "2026-11-28T20:00:00.000Z",
        estadoRunt: "ACTIVO",
      });
      const userModel = {
        findById: () => Promise.resolve(mockUser),
      } as unknown as Model<UserDocument>;

      await executeUpdateProfileSection(userModel, "u-edit", "motocicleta", {
        placaMoto: "SBQ88F",
        marcaMoto: "HONDA",
        lineaMoto: "CB160F",
        anioMoto: "2022",
        cilindraje: "162",
        tipoMoto: "Touring",
        seguroTodoRiesgo: "Sura",
        polizaNumero: "POL-999",
        verificadaRunt: "forged",
      });

      expect(mockUser.profile.motocicleta.seguroTodoRiesgo).toBe("Sura");
      expect(mockUser.profile.motocicleta.tipoMoto).toBe("Touring");
      expect(mockUser.profile.motocicleta.verificadaRunt).toBe("true");
      expect(mockUser.profile.motocicleta.verificadaAt).toBe(
        "2026-11-28T20:00:00.000Z",
      );
      expect(mockUser.profile.motocicleta.estadoRunt).toBe("ACTIVO");
    });

    it("revokes server-owned RUNT metadata when placaMoto changes (ID.RA-01)", async () => {
      const mockUser = makeEditableUser({
        placaMoto: "SBQ88F",
        marcaMoto: "HONDA",
        lineaMoto: "CB160F",
        anioMoto: "2022",
        cilindraje: "162",
        tipoMoto: "Naked",
        verificadaRunt: "true",
        verificadaAt: "2026-11-28T20:00:00.000Z",
        estadoRunt: "ACTIVO",
      });
      const userModel = {
        findById: () => Promise.resolve(mockUser),
      } as unknown as Model<UserDocument>;

      await executeUpdateProfileSection(userModel, "u-edit", "motocicleta", {
        placaMoto: "ZZZ99X",
        marcaMoto: "HONDA",
        lineaMoto: "CB160F",
        anioMoto: "2022",
        cilindraje: "162",
        tipoMoto: "Naked",
        verificadaRunt: "true",
      });

      expect(mockUser.profile.motocicleta.verificadaRunt).toBeUndefined();
      expect(mockUser.profile.motocicleta.verificadaAt).toBeUndefined();
      expect(mockUser.profile.motocicleta.estadoRunt).toBeUndefined();
    });
  });
});
