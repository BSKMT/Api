import { Logger } from "@nestjs/common";
import {
  buildContactData,
  findContactByEmail,
  tryCreateContact,
} from "./alegra-contact.helpers";

describe("Alegra contact builder & discovery", () => {
  const logger = new Logger("AlegraContactSpec");

  beforeEach(() => {
    jest.restoreAllMocks();
  });

  it("builds DIAN 2.1 contact with nameObject, mobile from celular, department, and NIT dv", () => {
    const person = buildContactData({
      email: "rider@bskmt.com",
      profile: {
        "datos-personales": {
          primerNombre: "Laura",
          segundoNombre: "Sofia",
          primerApellido: "Gomez",
          segundoApellido: "Diaz",
          tipoDocumento: "CC",
          numeroDocumento: "1012345678",
        },
        contacto: {
          celular: "3101234567",
          departamento: "Cundinamarca",
          ciudad: "Bogotá, D.C.",
          direccion: "Calle 100 # 10-20",
        },
      },
    });
    expect(person.nameObject).toEqual({
      firstName: "Laura",
      secondName: "Sofia",
      lastName: "Gomez",
      secondLastName: "Diaz",
    });
    expect(person.mobile).toBe("3101234567");
    expect(person.address).toEqual({
      address: "Calle 100 # 10-20",
      department: "Bogotá D.C.",
      city: "Bogotá, D.C.",
      country: "Colombia",
    });
    expect(person.settings).toEqual({ sendElectronicDocuments: true });

    const profileKeyUser = buildContactData({
      email: "rider2@bskmt.com",
      profile: {
        "datos-personales": {
          primerNombre: "Jhon",
          segundoNombre: "Javier",
          primerApellido: "Cortes",
          segundoApellido: "Florez",
          tipoDocumento: "Cédula de Extranjería",
          numeroDocumento: "1045424704",
        },
        contacto: {
          celular: "+573246838490",
          telefonoFijo: "+576015551234",
          departamento: "Cundinamarca",
          ciudad: "Bogotá",
          direccionResidencia: "cr 70h#127c-34",
          codigoPostal: "111011",
        },
      },
    });
    expect(profileKeyUser.identificationObject).toEqual({
      type: "CE",
      number: "1045424704",
    });
    expect(profileKeyUser.phonePrimary).toBe("+576015551234");
    expect(profileKeyUser.address).toEqual({
      address: "cr 70h#127c-34",
      department: "Bogotá D.C.",
      city: "Bogotá, D.C.",
      zipCode: "111011",
      country: "Colombia",
    });

    const company = buildContactData({
      email: "facturacion@empresa.co",
      identityVerification: {
        fullName: "Motear SAS",
        documentType: "NIT",
        documentNumber: "901444877-6",
      },
    });
    expect(company.kindOfPerson).toBe("LEGAL_ENTITY");
    expect(company.identificationObject).toEqual({
      type: "NIT",
      number: "901444877",
      dv: "6",
    });

    // VFK-08: Verifik canonical codes & labels (PA, Permiso de Protección Temporal, CD) map cleanly to DIAN 2.1
    const passportUser = buildContactData({
      email: "pa@bskmt.com",
      identityVerification: {
        fullName: "Carlos Ruiz",
        documentType: "PA",
        documentNumber: "AB123456",
      },
    });
    expect(passportUser.identificationObject).toEqual({
      type: "PASSPORT",
      number: "AB123456",
    });

    const pptUser = buildContactData({
      email: "ppt@bskmt.com",
      profile: {
        "datos-personales": {
          primerNombre: "Luis",
          primerApellido: "Silva",
          tipoDocumento: "Permiso de Protección Temporal",
          numeroDocumento: "2081381",
        },
      },
    });
    expect(pptUser.identificationObject).toEqual({
      type: "PPT",
      number: "2081381",
    });

    const diplomaticUser = buildContactData({
      email: "cd@bskmt.com",
      identityVerification: {
        fullName: "Ana Diplomatica",
        documentType: "CD",
        documentNumber: "CD998877",
      },
    });
    expect(diplomaticUser.identificationObject).toEqual({
      type: "DIE",
      number: "CD998877",
    });
  });

  it("ignores inactive contacts when searching by email and reuses contactId on 400 code 2006", async () => {
    const makeRequest = jest.fn(() =>
      Promise.resolve([
        {
          id: "1",
          email: "rider@bskmt.com",
          status: "inactive",
          type: ["client"],
        },
        {
          id: "8",
          email: "rider@bskmt.com",
          status: "active",
          type: ["client"],
        },
      ]),
    );
    const found = await findContactByEmail(
      makeRequest as never,
      "rider@bskmt.com",
    );
    expect(found?.id).toBe("8");

    const makeDetailed = jest.fn(() =>
      Promise.resolve({
        ok: false,
        status: 400,
        data: null,
        errorText: JSON.stringify({ code: 2006, contactId: "42" }),
      }),
    );
    const reused = await tryCreateContact(
      makeDetailed as never,
      { name: "Test", type: ["client"] },
      logger,
    );
    expect(reused).toBe("42");

    // Fallback: if Alegra returns 400 on optional address validation, retry without address
    const makeDetailedAddressFallback = jest
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        status: 400,
        data: null,
        errorText: JSON.stringify({ message: "Invalid department/city" }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 201,
        data: { id: "99" },
        errorText: null,
      });
    const createdFallback = await tryCreateContact(
      makeDetailedAddressFallback as never,
      {
        name: "Test Fallback",
        type: ["client"],
        address: {
          city: "Unknown",
          department: "Unknown",
          country: "Colombia",
        },
      },
      logger,
    );
    expect(createdFallback).toBe("99");
    expect(makeDetailedAddressFallback).toHaveBeenCalledTimes(2);
    const retryCalls = makeDetailedAddressFallback.mock.calls as unknown[][];
    expect(retryCalls[1]?.[2]).not.toHaveProperty("address");
  });
});
