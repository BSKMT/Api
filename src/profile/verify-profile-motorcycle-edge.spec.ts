import {
  BadRequestException,
  ServiceUnavailableException,
} from "@nestjs/common";
import type { Model } from "mongoose";
import { executeUpdateProfileSection } from "../users/users-profile.helper";
import type { UserDocument } from "../users/schemas/user.schema";
import {
  buildProfileGarageService,
  sampleRuntRecord,
} from "./verify-profile-motorcycle.test-helpers";

describe("VerifyProfileMotorcycle Edge Cases & RUNT Profile Revocation", () => {
  describe("GarageService lookupVehicleByPlate & fallback guards", () => {
    it("allows lookupVehicleByPlate with optional Licencia de Tránsito owner doc and preserves 404 over 403", async () => {
      const verifyRuntCalls: Array<unknown[]> = [];
      const { service } = buildProfileGarageService({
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

      const { service: fallbackSvc } = buildProfileGarageService({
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
      const { service } = buildProfileGarageService({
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

      const { service } = buildProfileGarageService({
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
      const { service } = buildProfileGarageService({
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
      const { service } = buildProfileGarageService({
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
