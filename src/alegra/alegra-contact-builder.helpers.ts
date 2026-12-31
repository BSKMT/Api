import type { AlegraContactCreate } from "./alegra.interfaces";

const PERSON_DOC_TYPES = new Set([
  "CC",
  "CE",
  "TI",
  "PASSPORT",
  "PEP",
  "DIE",
  "FOREIGN_NIT",
  "PPT",
]);

function readTrimmedString(
  record: Record<string, unknown>,
  key: string,
): string | undefined {
  const val = record[key];
  return typeof val === "string" && val.trim().length > 0
    ? val.trim()
    : undefined;
}

export function normalizeIdForComparison(
  value: string | null | undefined,
): string {
  if (!value) return "";
  return value.replace(/[^0-9A-Za-z]/g, "").toUpperCase();
}

const DOCUMENT_LABEL_TO_ALEGRA_CODE: Record<string, string> = {
  CC: "CC",
  "CEDULA DE CIUDADANIA": "CC",
  "CEDULA CIUDADANIA": "CC",
  CE: "CE",
  "CEDULA DE EXTRANJERIA": "CE",
  "CEDULA EXTRANJERIA": "CE",
  TI: "TI",
  "TARJETA DE IDENTIDAD": "TI",
  PASSPORT: "PASSPORT",
  PASAPORTE: "PASSPORT",
  PA: "PASSPORT",
  PP: "PASSPORT",
  PEP: "PEP",
  "PERMISO ESPECIAL DE PERMANENCIA": "PEP",
  PPT: "PPT",
  "PERMISO POR PROTECCION TEMPORAL": "PPT",
  "PERMISO DE PROTECCION TEMPORAL": "PPT",
  CD: "DIE",
  "CARNE DIPLOMATICO": "DIE",
  DIE: "DIE",
  "DOCUMENTO DE IDENTIFICACION EXTRANJERO": "DIE",
  FOREIGN_NIT: "FOREIGN_NIT",
  "NIT DE OTRO PAIS": "FOREIGN_NIT",
  NIT: "NIT",
};

const BOGOTA_CITY_ALIASES = new Set([
  "bogota",
  "bogota d.c.",
  "bogota dc",
  "bogota, d.c.",
  "bogota, dc",
  "santafe de bogota",
  "santa fe de bogota",
]);

const BOGOTA_DEPT_ALIASES = new Set([
  "bogota",
  "bogota d.c.",
  "bogota dc",
  "bogota, d.c.",
  "distrito capital",
  "bogota distrito capital",
]);

function normalizeTextForLookup(value: string): string {
  return value
    .normalize("NFD")
    .replaceAll(/[\u0300-\u036f]/g, "")
    .replaceAll(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

export function mapDocumentTypeToAlegra(rawType?: string | null): {
  type: string;
  kindOfPerson: "PERSON_ENTITY" | "LEGAL_ENTITY";
} {
  const normalized = normalizeTextForLookup(rawType ?? "CC").toUpperCase();
  const mapped = DOCUMENT_LABEL_TO_ALEGRA_CODE[normalized] ?? normalized;
  if (mapped === "NIT") {
    return { type: "NIT", kindOfPerson: "LEGAL_ENTITY" };
  }
  if (PERSON_DOC_TYPES.has(mapped)) {
    return { type: mapped, kindOfPerson: "PERSON_ENTITY" };
  }
  return { type: "CC", kindOfPerson: "PERSON_ENTITY" };
}

function buildPersonNameObject(
  dp: Record<string, unknown>,
  fullName: string,
): AlegraContactCreate["nameObject"] | undefined {
  const firstName = readTrimmedString(dp, "primerNombre");
  const secondName = readTrimmedString(dp, "segundoNombre");
  const lastName = readTrimmedString(dp, "primerApellido");
  const secondLastName = readTrimmedString(dp, "segundoApellido");

  if (firstName && lastName) {
    return {
      firstName: firstName.slice(0, 50),
      ...(secondName ? { secondName: secondName.slice(0, 50) } : {}),
      lastName: lastName.slice(0, 50),
      ...(secondLastName
        ? { secondLastName: secondLastName.slice(0, 50) }
        : {}),
    };
  }

  const tokens = fullName.trim().split(/\s+/).filter(Boolean);
  if (tokens.length < 2) return undefined;
  const primaryLastName =
    tokens.length >= 3 ? (tokens.at(-2) ?? "") : tokens[1];
  const secondaryLastName =
    tokens.length >= 3 ? (tokens.at(-1) ?? "").slice(0, 50) : undefined;
  return {
    firstName: tokens[0].slice(0, 50),
    ...(tokens.length >= 4 ? { secondName: tokens[1].slice(0, 50) } : {}),
    lastName: primaryLastName.slice(0, 50),
    ...(secondaryLastName ? { secondLastName: secondaryLastName } : {}),
  };
}

type AlegraIdentificationObject = NonNullable<
  AlegraContactCreate["identificationObject"]
>;

function buildIdentificationFields(
  rawIdentification: string,
  docType: string,
): {
  identification: string;
  identificationObject: AlegraIdentificationObject;
} {
  const trimmed = rawIdentification.trim().slice(0, 20);
  if (docType === "NIT") {
    const nitMatch = /^(\d{5,15})-(\d)$/.exec(trimmed);
    if (nitMatch) {
      return {
        identification: nitMatch[1],
        identificationObject: {
          type: "NIT",
          number: nitMatch[1],
          dv: nitMatch[2],
        },
      };
    }
  }
  return {
    identification: trimmed,
    identificationObject: {
      type: docType,
      number: trimmed,
    },
  };
}

function buildAddressField(
  ct: Record<string, unknown>,
): AlegraContactCreate["address"] | undefined {
  let city = readTrimmedString(ct, "ciudad")?.slice(0, 100);
  let department = readTrimmedString(ct, "departamento")?.slice(0, 100);
  const address = (
    readTrimmedString(ct, "direccionResidencia") ||
    readTrimmedString(ct, "direccion")
  )?.slice(0, 100);
  const zipCode = readTrimmedString(ct, "codigoPostal")?.slice(0, 20);

  // Colombia DIAN 2.1 DIVIPOLA normalization: Bogotá belongs to department
  // "Bogotá D.C." (city "Bogotá, D.C."), never "Cundinamarca".
  const normalizedCity = city ? normalizeTextForLookup(city) : "";
  const normalizedDept = department ? normalizeTextForLookup(department) : "";
  if (BOGOTA_CITY_ALIASES.has(normalizedCity)) {
    city = "Bogotá, D.C.";
    department = "Bogotá D.C.";
  } else if (BOGOTA_DEPT_ALIASES.has(normalizedDept)) {
    department = "Bogotá D.C.";
    if (!city) {
      city = "Bogotá, D.C.";
    }
  }

  if (!city && !department && !address) return undefined;
  return {
    ...(address ? { address } : {}),
    ...(department ? { department } : {}),
    ...(city ? { city } : {}),
    ...(zipCode ? { zipCode } : {}),
    country: "Colombia",
  };
}

export function buildContactData(user: {
  email: string;
  phone?: string | null;
  identityVerification?: {
    fullName: string;
    documentType: string;
    documentNumber: string;
  } | null;
  profile?: Record<string, Record<string, unknown>>;
}): AlegraContactCreate {
  const iv = user.identityVerification;
  const dp = user.profile?.["datos-personales"] ?? {};
  const ct = user.profile?.["contacto"] ?? {};

  const nameParts = [
    readTrimmedString(dp, "primerNombre"),
    readTrimmedString(dp, "segundoNombre"),
    readTrimmedString(dp, "primerApellido"),
    readTrimmedString(dp, "segundoApellido"),
  ]
    .filter(Boolean)
    .join(" ")
    .trim();

  const rawFullName = iv?.fullName?.trim() || nameParts || user.email;
  const fullName = rawFullName.trim() || user.email;

  const identification =
    iv?.documentNumber?.trim() || readTrimmedString(dp, "numeroDocumento");
  const rawDocType =
    iv?.documentType?.trim() || readTrimmedString(dp, "tipoDocumento");
  const docMapping = mapDocumentTypeToAlegra(rawDocType);

  const mobile =
    readTrimmedString(ct, "celular") ||
    user.phone?.trim() ||
    readTrimmedString(ct, "telefonoFijo") ||
    readTrimmedString(ct, "telefono");
  const phonePrimary =
    readTrimmedString(ct, "telefonoFijo") ||
    readTrimmedString(ct, "telefono") ||
    mobile;

  const contactData: AlegraContactCreate = {
    name: String(fullName).slice(0, 100),
    email: user.email.trim(),
    ...(phonePrimary ? { phonePrimary: phonePrimary.slice(0, 50) } : {}),
    ...(mobile ? { mobile: mobile.slice(0, 50) } : {}),
    type: ["client"],
    status: "active",
    kindOfPerson: docMapping.kindOfPerson,
    regime: "SIMPLIFIED_REGIME",
    settings: { sendElectronicDocuments: true },
  };

  if (docMapping.kindOfPerson === "PERSON_ENTITY") {
    const nameObject = buildPersonNameObject(dp, fullName);
    if (nameObject) {
      contactData.nameObject = nameObject;
    }
  }

  const address = buildAddressField(ct);
  if (address) {
    contactData.address = address;
  }

  if (identification) {
    const idFields = buildIdentificationFields(identification, docMapping.type);
    contactData.identification = idFields.identification;
    contactData.identificationObject = idFields.identificationObject;
  }

  return contactData;
}
