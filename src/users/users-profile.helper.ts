import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from "@nestjs/common";
import { Model } from "mongoose";
import { UserDocument, REQUIRED_PROFILE_SECTIONS } from "./schemas/user.schema";
import { UpdateProfileSectionDto } from "../profile/dto/update-profile-section.dto";
import { DeleteProfileSectionDto } from "../profile/dto/delete-profile-section.dto";
import {
  getColombiaDate,
  generateOfficialNumber,
  syncPhoneIfChanged,
  clearOfficialDriverLicenseFields,
  LEGAL_API_LOCKED_FIELDS,
} from "./users-official-number.helper";

export async function executeEnsureOfficialNumber(
  userModel: Model<UserDocument>,
  user: UserDocument | Record<string, unknown>,
): Promise<string> {
  const profile =
    (user as { profile?: Record<string, Record<string, unknown>> }).profile ??
    {};
  const memSection = profile["membresia-ecosistema"] ?? {};
  const currentNum =
    typeof memSection.numeroMiembro === "string"
      ? memSection.numeroMiembro
      : "";
  const isMember =
    (user as { membershipLevel?: string }).membershipLevel === "Legend";
  const expectedPrefix = isMember ? "901412" : "901411";

  if (new RegExp(String.raw`^${expectedPrefix}\d{4}$`).test(currentNum)) {
    return currentNum;
  }

  let suffix: string | undefined;
  const match10 = /^90141[12](\d{4})$/.exec(currentNum);
  if (match10) {
    suffix = match10[1];
  }

  const newNumber = await generateOfficialNumber(userModel, isMember, suffix);

  const userId = (user as { _id?: string })._id;
  if (userId) {
    memSection.numeroMiembro = newNumber;
    if (!memSection.fechaIngreso) {
      memSection.fechaIngreso = getColombiaDate();
    }
    profile["membresia-ecosistema"] = memSection;
    await userModel.updateOne(
      { _id: userId },
      { $set: { "profile.membresia-ecosistema": memSection } },
    );
  }

  return newNumber;
}

async function ensureMembershipSectionOnComplete(
  userModel: Model<UserDocument>,
  user: UserDocument,
  profile: Record<string, unknown>,
): Promise<void> {
  const memSection =
    (profile["membresia-ecosistema"] as Record<string, unknown> | undefined) ??
    {};
  memSection.fechaIngreso ??= getColombiaDate();
  const numMiembro =
    typeof memSection.numeroMiembro === "string"
      ? memSection.numeroMiembro
      : "";
  if (!numMiembro || !/^90141[12]\d{4}$/.test(numMiembro)) {
    const isMember = user.membershipLevel === "Legend";
    memSection.numeroMiembro = await generateOfficialNumber(
      userModel,
      isMember,
    );
  }
  profile["membresia-ecosistema"] = memSection;
}

function handleSectionPreUpdates(
  user: UserDocument,
  sectionId: string,
  sanitizedData: Record<string, unknown>,
): void {
  if (sectionId === "contacto") {
    syncPhoneIfChanged(user, sanitizedData);
  }
}

const MOTO_RUNT_META_FIELDS = [
  "verificadaRunt",
  "verificadaAt",
  "estadoRunt",
] as const;

const MOTO_RUNT_AUTHORITATIVE_FIELDS = [
  "soatVigencia",
  "tecnomecanicaVigencia",
  "marcaMoto",
  "lineaMoto",
  "anioMoto",
  "cilindraje",
  "colorMoto",
  "documentoPropietario",
  "tipoDocumentoPropietario",
] as const;

const KYC_LOCKED_PERSONAL_FIELDS = [
  "tipoDocumento",
  "numeroDocumento",
  "primerNombre",
  "segundoNombre",
  "primerApellido",
  "segundoApellido",
  "nacionalidad",
] as const;

const KYC_LOCKED_IF_POPULATED_FIELDS = ["fechaNacimiento", "genero"] as const;

export interface CertifiedIdentitySnapshot {
  dateOfBirth?: string | null;
  gender?: string | null;
}

function hasNonEmptyString(val: unknown): boolean {
  return typeof val === "string" && val.trim().length > 0;
}

/**
 * Returns optional `datos-personales` fields that were actually returned and
 * certified by the official identity provider (Verifik). Fields not returned
 * by the provider (e.g. standard `/v2/co/cedula` which omits DOB and gender)
 * remain user-editable so members can complete and correct them.
 */
export function getCertifiedOptionalPersonalFields(
  identityVerification?: CertifiedIdentitySnapshot | null,
  personalSection?: Record<string, unknown> | null,
): string[] {
  if (!identityVerification) return [];
  const certified: string[] = [];
  const hasDob = hasNonEmptyString(identityVerification.dateOfBirth);
  const hasGender = hasNonEmptyString(identityVerification.gender);
  if (
    hasDob &&
    (!personalSection || hasNonEmptyString(personalSection.fechaNacimiento))
  ) {
    certified.push("fechaNacimiento");
  }
  if (
    hasGender &&
    (!personalSection || hasNonEmptyString(personalSection.genero))
  ) {
    certified.push("genero");
  }
  return certified;
}

function normalizePlateValue(val: unknown): string {
  if (typeof val !== "string") return "";
  return val
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "");
}

function normalizeComparableString(val: unknown): string {
  if (typeof val === "string")
    return val.trim().replace(/\s+/g, " ").toLowerCase();
  if (typeof val === "number") return String(val);
  return "";
}

function hasOfficialLicenseConsultation(
  section?: Record<string, unknown> | null,
): boolean {
  if (!section) return false;
  return (
    section.licenciaVerificadaRunt === "true" ||
    section.licenciaVerificadaRunt === true ||
    section.licenciaEstadoRunt === "NO_REGISTRA"
  );
}

function mergePreservedFields(
  existing: Record<string, unknown>,
  sanitizedData: Record<string, unknown>,
  fields: readonly string[],
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...sanitizedData };
  for (const field of fields) {
    if (existing[field] !== undefined) {
      merged[field] = existing[field];
    }
  }
  return merged;
}

function mergeVerifiedPersonalSection(
  existing: Record<string, unknown>,
  sanitizedData: Record<string, unknown>,
  certifiedOptionalFields: readonly string[],
): Record<string, unknown> {
  const merged = mergePreservedFields(
    existing,
    sanitizedData,
    KYC_LOCKED_PERSONAL_FIELDS,
  );
  for (const field of KYC_LOCKED_IF_POPULATED_FIELDS) {
    if (!certifiedOptionalFields.includes(field)) continue;
    const prevVal = existing[field];
    if (hasNonEmptyString(prevVal)) {
      merged[field] = prevVal;
    }
  }
  return merged;
}

function mergeMotorcycleSection(
  existing: Record<string, unknown>,
  sanitizedData: Record<string, unknown>,
): Record<string, unknown> {
  // ID.RA-01: Preserve server-owned RUNT verification metadata ONLY when plate AND
  // all RUNT-authoritative fields remain unmodified; editing any RUNT field revokes verification.
  const prevPlate = normalizePlateValue(existing.placaMoto);
  const nextPlate = normalizePlateValue(sanitizedData.placaMoto);
  if (!prevPlate || prevPlate !== nextPlate) {
    return sanitizedData;
  }
  const runtFieldModified = MOTO_RUNT_AUTHORITATIVE_FIELDS.some((field) => {
    const prevVal = normalizeComparableString(existing[field]);
    if (!prevVal) return false;
    const nextVal = normalizeComparableString(sanitizedData[field]);
    return nextVal !== prevVal;
  });
  if (runtFieldModified) {
    return sanitizedData;
  }
  return mergePreservedFields(existing, sanitizedData, MOTO_RUNT_META_FIELDS);
}

function applySectionToProfile(
  profile: Record<string, unknown>,
  sectionId: string,
  sanitizedData: Record<string, unknown>,
  isIdentityVerified = false,
  certifiedOptionalFields: readonly string[] = [],
): void {
  const existing =
    (profile[sectionId] as Record<string, unknown> | undefined) ?? {};
  switch (sectionId) {
    case "membresia-ecosistema":
      profile[sectionId] = { ...existing, ...sanitizedData };
      break;
    case "datos-personales":
      profile[sectionId] = isIdentityVerified
        ? mergeVerifiedPersonalSection(
            existing,
            sanitizedData,
            certifiedOptionalFields,
          )
        : sanitizedData;
      break;
    case "contacto":
      profile[sectionId] = mergePreservedFields(existing, sanitizedData, [
        "correoInstitucional",
      ]);
      break;
    case "motocicleta":
      profile[sectionId] = mergeMotorcycleSection(existing, sanitizedData);
      break;
    case "documentacion-legal":
      // PR.DS-05 / PR.DS-06: All 9 RUNT license fields are strictly server-owned
      // (stripped from client payloads in UpdateProfileSectionDto). Preserve the
      // existing RUNT-sourced values while letting non-API fields (e.g. poseeSeguroMoto)
      // be updated by the member.
      profile[sectionId] = mergePreservedFields(
        existing,
        sanitizedData,
        LEGAL_API_LOCKED_FIELDS,
      );
      break;
    default:
      profile[sectionId] = sanitizedData;
      break;
  }
}

export const SECTION_REQUIRED_FIELDS: Record<string, string[]> = {
  "datos-personales": [
    "primerNombre",
    "primerApellido",
    "tipoDocumento",
    "numeroDocumento",
    "fechaNacimiento",
    "nacionalidad",
  ],
  contacto: [
    "celular",
    "direccionResidencia",
    "barrio",
    "ciudad",
    "departamento",
    "contactoEmergenciaNombre",
    "contactoEmergenciaParentesco",
    "contactoEmergenciaTelefono",
  ],
  motocicleta: [
    "marcaMoto",
    "lineaMoto",
    "anioMoto",
    "cilindraje",
    "placaMoto",
    "tipoMoto",
  ],
  "salud-seguridad": ["grupoSanguineo", "eps"],
  "documentacion-legal": [
    "licenciaConduccionCategoria",
    "licenciaConduccionNumero",
    "poseeSeguroMoto",
  ],
  "experiencia-motera": ["anosExperiencia"],
};

export function isSectionValid(
  sectionId: string,
  data: Record<string, unknown>,
  isIdentityVerified = false,
): boolean {
  if (sectionId === "datos-personales" && !isIdentityVerified) {
    return false;
  }
  const reqFields = SECTION_REQUIRED_FIELDS[sectionId];
  if (!reqFields) return true;
  return reqFields.every((f) => {
    const val = data[f];
    if (typeof val === "string") {
      return val.trim().length > 0;
    }
    if (typeof val === "number") {
      return !Number.isNaN(val);
    }
    if (typeof val === "boolean") {
      return true;
    }
    return false;
  });
}

export async function executeUpdateProfileSection(
  userModel: Model<UserDocument>,
  userId: string,
  sectionId: string,
  sectionData: Record<string, unknown>,
): Promise<UserDocument> {
  if (!UpdateProfileSectionDto.isValidSectionId(sectionId)) {
    throw new BadRequestException(`Sección inválida: ${sectionId}`);
  }
  const sanitizedData = UpdateProfileSectionDto.sanitize(
    sectionData,
    sectionId,
  );
  const user = await userModel.findById(userId);
  if (!user) {
    throw new NotFoundException("Usuario no encontrado");
  }

  if (sectionId === "datos-personales" && !user.identityVerified) {
    throw new BadRequestException(
      "Debes verificar tu documento de identidad con el registro oficial antes de guardar los datos personales.",
    );
  }

  const profile = user.profile ?? {};

  if (
    sectionId === "documentacion-legal" &&
    !hasOfficialLicenseConsultation(profile["documentacion-legal"])
  ) {
    throw new BadRequestException(
      "Debes consultar tu licencia de conducción en el RUNT antes de guardar Documentación Legal.",
    );
  }

  handleSectionPreUpdates(user, sectionId, sanitizedData);

  const certifiedOptionalFields = user.identityVerified
    ? getCertifiedOptionalPersonalFields(
        user.identityVerification,
        profile["datos-personales"],
      )
    : [];

  applySectionToProfile(
    profile,
    sectionId,
    sanitizedData,
    Boolean(user.identityVerified),
    certifiedOptionalFields,
  );

  const mergedSection = profile[sectionId] ?? sanitizedData;
  const sectionComplete = isSectionValid(
    sectionId,
    mergedSection,
    Boolean(user.identityVerified),
  );
  let completedSections = [...(user.completedSections ?? [])];
  if (sectionComplete) {
    if (!completedSections.includes(sectionId)) {
      completedSections.push(sectionId);
    }
  } else {
    completedSections = completedSections.filter((s) => s !== sectionId);
  }

  const profileCompleted =
    REQUIRED_PROFILE_SECTIONS.every((s) => completedSections.includes(s)) &&
    Boolean(user.identityVerified);

  if (profileCompleted && !user.profileCompleted) {
    await ensureMembershipSectionOnComplete(userModel, user, profile);
  }

  user.profile = profile;
  user.completedSections = completedSections;
  user.profileCompleted = profileCompleted;
  user.markModified("profile");

  return user.save();
}

export async function executeDeleteProfileSection(
  userModel: Model<UserDocument>,
  userId: string,
  sectionId: string,
): Promise<UserDocument> {
  if (
    !DeleteProfileSectionDto.isValidSectionId(sectionId) ||
    sectionId === "membresia-ecosistema"
  ) {
    throw new BadRequestException(`Sección inválida: ${sectionId}`);
  }
  const user = await userModel.findById(userId);
  if (!user) {
    throw new NotFoundException("Usuario no encontrado");
  }

  if (sectionId === "datos-personales" && user.identityVerified) {
    throw new ForbiddenException(
      "No puedes eliminar tus datos personales una vez verificada tu identidad. Contacta a soporte para correcciones.",
    );
  }

  const profile = user.profile ?? {};
  const existing =
    (profile[sectionId] as Record<string, unknown> | undefined) ?? {};

  if (sectionId === "documentacion-legal") {
    profile[sectionId] = mergePreservedFields(
      existing,
      {},
      LEGAL_API_LOCKED_FIELDS,
    );
  } else if (sectionId === "contacto") {
    profile[sectionId] = mergePreservedFields(existing, {}, [
      "correoInstitucional",
    ]);
    user.phone = null;
    user.phoneVerified = false;
    user.phoneVerifiedAt = null;
    user.pendingPhone = null;
    user.pendingPhoneVerificationId = null;
  } else {
    profile[sectionId] = {};
  }

  const completedSections = (user.completedSections ?? []).filter(
    (s) => s !== sectionId,
  );

  user.profile = profile;
  user.completedSections = completedSections;
  if (sectionId === "datos-personales") {
    user.identityVerified = false;
    user.identityVerifiedAt = undefined;
    user.identityVerification = undefined;
    clearOfficialDriverLicenseFields(user);
  }
  user.profileCompleted =
    REQUIRED_PROFILE_SECTIONS.every((s) =>
      user.completedSections.includes(s),
    ) && Boolean(user.identityVerified);
  user.markModified("profile");

  return user.save();
}
