import { BadRequestException } from "@nestjs/common";
import type { UserDocument } from "../users/schemas/user.schema";
import { extractAndValidateDocument } from "./identity-verification.helpers";
import { parseOfficialNames } from "./identity-verification-matcher";
import { resetIdentityIfDocumentChanged } from "../users/users-official-number.helper";
import { makeMockIdentityUser } from "./identity-verification.test-helpers";

describe("IdentityVerificationService Document Rules & Parsing", () => {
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
      const user = makeMockIdentityUser({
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
});
