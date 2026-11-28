import { validate } from "class-validator";
import { plainToInstance } from "class-transformer";
import { BadRequestException } from "@nestjs/common";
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

    it("normalizes documentType, enforces H-02 KYC binding, stores profile labels, and maps generic RUNT classType", async () => {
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
                record: {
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
                },
              });
            },
          },
        });

      const res = await service.verifyAndSyncProfileMotorcycle("u1", {
        plate: "sbq-88f",
        documentType: "Cédula de Ciudadanía",
        documentNumber: "9999999999",
      });

      expect(res.ok).toBe(true);
      expect(res.ownershipVerified).toBe(true);
      // H-02: Must query Verifik with authenticated user's KYC doc, not dto.documentNumber
      expect(verifyRuntCalls).toEqual([["CC", "1031165404", "SBQ88F"]]);

      const savedProfile = getSavedMotoProfile();
      expect(savedProfile?.tipoDocumentoPropietario).toBe(
        "Cédula de Ciudadanía",
      );
      // Preserves valid user motorcycle style instead of overwriting with "MOTOCICLETA"
      expect(savedProfile?.tipoMoto).toBe("Adventure / Dual Sport");
      expect(savedProfile?.verificadaRunt).toBe("true");
      expect(savedProfile?.soatVigencia).toBe("2027-05-22");
      expect(savedProfile?.tecnomecanicaVigencia).toBe("2027-06-05");

      const garageMoto = getSavedGarageMoto();
      expect(garageMoto?.runtDocumentType).toBe("CC");
      expect(garageMoto?.isRuntVerified).toBe(true);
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

    it("does not make a redundant plate-only call when Verifik returns unauthorized (401/403)", async () => {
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

      await expect(
        service.verifyAndSyncProfileMotorcycle("u-unauth", { plate: "SBQ88F" }),
      ).rejects.toThrow(BadRequestException);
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
