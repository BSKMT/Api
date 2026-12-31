import { Logger } from "@nestjs/common";
import {
  REQUIRED_PROFILE_SECTIONS,
  UserDocument,
} from "../users/schemas/user.schema";
import {
  VerifikDocumentType,
  VerifikDriverLicenseRecord,
  VerifikIdentityRecord,
  VerifikService,
} from "../verifik/verifik.service";
import { maskDocument, sanitizeForLog } from "../common/utils/log-redact.util";
import {
  mapOfficialGenderToLabel,
  mapVerifikTypeToLabel,
  parseOfficialNames,
} from "./identity-verification-matcher";
import type { DriverLicenseSummary } from "./identity-verification.types";
import { toIsoDate } from "./identity-verification-checks";
import { isSectionValid } from "../users/users-profile.helper";

function applyNameFields(
  updated: Record<string, unknown>,
  filled: string[],
  parsedNames: ReturnType<typeof parseOfficialNames>,
): void {
  updated.primerNombre = parsedNames.primerNombre;
  filled.push("primerNombre");

  updated.segundoNombre = parsedNames.segundoNombre || "";
  if (parsedNames.segundoNombre) {
    filled.push("segundoNombre");
  }

  updated.primerApellido = parsedNames.primerApellido;
  filled.push("primerApellido");

  updated.segundoApellido = parsedNames.segundoApellido || "";
  if (parsedNames.segundoApellido) {
    filled.push("segundoApellido");
  }
}

export function applyOfficialPersonalData(
  personal: Record<string, unknown>,
  record: VerifikIdentityRecord,
  verifikType: VerifikDocumentType,
  documentNumber: string,
): {
  updated: Record<string, unknown>;
  filled: string[];
  parsedNames: ReturnType<typeof parseOfficialNames>;
} {
  const updated = { ...personal };
  const filled: string[] = [];
  const parsedNames = parseOfficialNames(record);

  updated.tipoDocumento = mapVerifikTypeToLabel(verifikType);
  updated.numeroDocumento = documentNumber;

  applyNameFields(updated, filled, parsedNames);

  const isoDob = record.dateOfBirth ? toIsoDate(record.dateOfBirth) : null;
  if (isoDob) {
    updated.fechaNacimiento = isoDob;
    filled.push("fechaNacimiento");
  }

  const mappedGender = record.gender
    ? mapOfficialGenderToLabel(record.gender)
    : null;
  if (mappedGender) {
    updated.genero = mappedGender;
    filled.push("genero");
  }

  updated.nacionalidad =
    verifikType === "CC" ? "Colombiana" : updated.nacionalidad || "Extranjera";
  filled.push("nacionalidad");

  return { updated, filled, parsedNames };
}

function resolveExpiryDate(
  catValidUntil?: string | null,
  licExpiryDate?: string | null,
): string | null {
  const rawDate = catValidUntil || licExpiryDate;
  if (!rawDate) return null;
  return toIsoDate(rawDate) ?? rawDate;
}

export function applyDriverLicenseRecordToProfile(
  lic: VerifikDriverLicenseRecord,
  fallbackDocNumber: string,
  profile: Record<string, Record<string, unknown>>,
): DriverLicenseSummary | null {
  if (lic.status === "DESCONOCIDO") {
    return null;
  }

  const nowIso = new Date().toISOString();
  const legal = profile["documentacion-legal"] ?? {};

  if (lic.status === "NO_REGISTRA") {
    legal.licenciaVerificadaRunt = "false";
    legal.licenciaEstadoRunt = "NO_REGISTRA";
    legal.licenciaVerificadaAt = nowIso;
    legal.licenciaConduccionCategoria = "No aplica";
    legal.licenciaConduccionNumero = "No registra en RUNT";
    legal.licenciaVigencia = "";
    legal.licenciaRestricciones = "Ninguna";
    legal.licenciaOrganismoTransito = "";
    legal.licenciaCategoriasActivas = "";
    profile["documentacion-legal"] = legal;
    return {
      number: "No registra en RUNT",
      category: "No aplica",
      activeCategories: [],
      expiryDate: null,
      expeditionDate: null,
      authority: null,
      restrictions: "Ninguna",
      status: "NO_REGISTRA",
    };
  }

  const isMotoCategory = (category: string): boolean => {
    const upper = category.trim().toUpperCase();
    return upper === "A2" || upper === "A1" || upper.startsWith("A");
  };
  const isActiveCategory = (status?: string): boolean => {
    const upper = (status ?? "").trim().toUpperCase();
    return upper === "ACTIVA" || upper === "ACTIVO" || upper === "VIGENTE";
  };

  const activeA2 = lic.categories.find(
    (c) =>
      c.category.trim().toUpperCase() === "A2" && isActiveCategory(c.status),
  );
  const activeA1 = lic.categories.find(
    (c) =>
      c.category.trim().toUpperCase() === "A1" && isActiveCategory(c.status),
  );
  const activeMotoCat =
    activeA2 ??
    activeA1 ??
    lic.categories.find(
      (c) => isMotoCategory(c.category) && isActiveCategory(c.status),
    );
  const anyMotoCat = lic.categories.find((c) => isMotoCategory(c.category));
  const activeAnyCat = lic.categories.find((c) => isActiveCategory(c.status));
  const chosenCat =
    activeMotoCat ?? anyMotoCat ?? activeAnyCat ?? lic.categories[0];

  const category = (
    lic.primaryCategory ??
    chosenCat?.category ??
    lic.categories.map((c) => c.category).join(", ")
  )
    .trim()
    .toUpperCase();
  const activeCategories =
    lic.activeCategories && lic.activeCategories.length > 0
      ? lic.activeCategories
      : Array.from(
          new Set(
            lic.categories
              .filter((c) => isActiveCategory(c.status))
              .map((c) => c.category.trim().toUpperCase()),
          ),
        );
  const expiryDate = resolveExpiryDate(chosenCat?.validUntil, lic.expiryDate);
  const expeditionDate = resolveExpiryDate(
    chosenCat?.expeditionDate,
    lic.expeditionDate,
  );
  const licenseNumber =
    chosenCat?.licenceNumber ||
    lic.licenceNumber ||
    lic.documentNumber ||
    fallbackDocNumber;
  const restrictions = chosenCat?.restrictions || lic.restrictions || "Ninguna";
  const authority = chosenCat?.authority || lic.authority || null;

  legal.licenciaConduccionNumero = licenseNumber;
  if (category) {
    legal.licenciaConduccionCategoria = category;
  }
  legal.licenciaVigencia = expiryDate ?? "";
  legal.licenciaRestricciones = restrictions;
  legal.licenciaOrganismoTransito = authority ?? "";
  legal.licenciaCategoriasActivas = activeCategories.join(", ");
  legal.licenciaEstadoRunt = lic.status;
  legal.licenciaVerificadaRunt = "true";
  legal.licenciaVerificadaAt = nowIso;
  profile["documentacion-legal"] = legal;

  return {
    number: licenseNumber,
    category,
    activeCategories,
    expiryDate,
    expeditionDate,
    authority,
    restrictions,
    status: lic.status,
  };
}

export async function queryAndApplyDriverLicense(
  verifikService: VerifikService,
  verifikType: string,
  documentNumber: string,
  primerApellido: string | undefined,
  profile: Record<string, Record<string, unknown>>,
  logger: Logger,
): Promise<DriverLicenseSummary | null> {
  try {
    const lic = await verifikService.getDriverLicense(
      verifikType,
      documentNumber,
      primerApellido,
    );
    if (!lic || lic.status === "DESCONOCIDO") {
      return null;
    }
    return applyDriverLicenseRecordToProfile(lic, documentNumber, profile);
  } catch (err) {
    logger.warn(
      `Could not retrieve driver license for doc ${maskDocument(documentNumber)}: ${sanitizeForLog((err as Error).message)}`,
    );
    return null;
  }
}

export function buildIdentitySuccessMessage(
  personalSection: Record<string, unknown>,
  certifiedOptionalFields: readonly string[],
): string {
  const dob = personalSection.fechaNacimiento;
  const hasDob = typeof dob === "string" && dob.trim().length > 0;
  if (!hasDob && !certifiedOptionalFields.includes("fechaNacimiento")) {
    return "Tu identidad fue verificada correctamente. Completa tu fecha de nacimiento y pulsa Guardar Datos Personales para finalizar esta sección.";
  }
  return "Tu identidad fue verificada correctamente.";
}

export function updateProfileCompletion(user: UserDocument): void {
  const profile = user.profile ?? {};
  let completedSections = [...(user.completedSections ?? [])];

  for (const section of REQUIRED_PROFILE_SECTIONS) {
    const secData = profile[section] ?? {};
    const isValid = isSectionValid(
      section,
      secData,
      Boolean(user.identityVerified),
    );
    if (isValid) {
      if (!completedSections.includes(section)) {
        completedSections.push(section);
      }
    } else {
      completedSections = completedSections.filter((s) => s !== section);
    }
  }

  const profileCompleted =
    REQUIRED_PROFILE_SECTIONS.every((s) => completedSections.includes(s)) &&
    Boolean(user.identityVerified);

  user.completedSections = completedSections;
  user.profileCompleted = profileCompleted;
}
