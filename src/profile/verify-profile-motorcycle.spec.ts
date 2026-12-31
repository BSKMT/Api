import { validate } from "class-validator";
import { plainToInstance } from "class-transformer";
import { VerifyProfileMotorcycleDto } from "./dto/verify-profile-motorcycle.dto";
import { CreateMotorcycleDto } from "../garage/dto/create-motorcycle.dto";
import { UpdateMotorcycleDto } from "../garage/dto/update-motorcycle.dto";
import { VerifyRuntDto } from "../garage/dto/verify-runt.dto";
import {
  buildProfileGarageService,
  sampleRuntRecord,
} from "./verify-profile-motorcycle.test-helpers";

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

  describe("GarageService.verifyAndSyncProfileMotorcycle (Core RUNT ownership)", () => {
    it("defaults to authenticated user KYC document when dto.documentNumber is omitted and marks ownershipVerified=true", async () => {
      const verifyRuntCalls: Array<unknown[]> = [];
      const { service, getSavedMotoProfile, getSavedGarageMoto } =
        buildProfileGarageService({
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
        buildProfileGarageService({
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
      expect(res.ownershipVerified).toBe(false);
      expect(verifyRuntCalls).toEqual([["CC", "52123456", "SBQ88F"]]);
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
      const { service } = buildProfileGarageService({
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
      const { service } = buildProfileGarageService({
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
  });
});
