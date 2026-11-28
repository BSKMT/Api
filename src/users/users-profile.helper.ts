import { BadRequestException, NotFoundException } from "@nestjs/common";
import { Model } from "mongoose";
import { UserDocument, REQUIRED_PROFILE_SECTIONS } from "./schemas/user.schema";
import { UpdateProfileSectionDto } from "../profile/dto/update-profile-section.dto";
import { DeleteProfileSectionDto } from "../profile/dto/delete-profile-section.dto";
import {
  getColombiaDate,
  generateOfficialNumber,
  syncPhoneIfChanged,
  resetIdentityIfDocumentChanged,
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
  } else if (sectionId === "datos-personales" && user.identityVerified) {
    resetIdentityIfDocumentChanged(user, sanitizedData);
  }
}

function normalizePlateValue(val: unknown): string {
  return typeof val === "string"
    ? val
        .trim()
        .toUpperCase()
        .replace(/[^A-Z0-9]/g, "")
    : "";
}

function applySectionToProfile(
  profile: Record<string, unknown>,
  sectionId: string,
  sanitizedData: Record<string, unknown>,
): void {
  if (sectionId === "membresia-ecosistema") {
    const existing =
      (profile[sectionId] as Record<string, unknown> | undefined) ?? {};
    profile[sectionId] = { ...existing, ...sanitizedData };
  } else if (sectionId === "motocicleta") {
    // ID.RA-01: Preserve server-owned RUNT verification metadata ONLY when the plate
    // has not changed; changing the plate revokes prior RUNT verification.
    const existing =
      (profile[sectionId] as Record<string, unknown> | undefined) ?? {};
    const prevPlate = normalizePlateValue(existing.placaMoto);
    const nextPlate = normalizePlateValue(sanitizedData.placaMoto);
    const samePlate = Boolean(prevPlate) && prevPlate === nextPlate;
    profile[sectionId] = samePlate
      ? {
          ...sanitizedData,
          ...(existing.verificadaRunt !== undefined
            ? { verificadaRunt: existing.verificadaRunt }
            : {}),
          ...(existing.verificadaAt !== undefined
            ? { verificadaAt: existing.verificadaAt }
            : {}),
          ...(existing.estadoRunt !== undefined
            ? { estadoRunt: existing.estadoRunt }
            : {}),
        }
      : sanitizedData;
  } else {
    profile[sectionId] = sanitizedData;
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

  handleSectionPreUpdates(user, sectionId, sanitizedData);

  const profile = user.profile ?? {};
  applySectionToProfile(profile, sectionId, sanitizedData);

  const sectionComplete = isSectionValid(
    sectionId,
    sanitizedData,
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
  if (!DeleteProfileSectionDto.isValidSectionId(sectionId)) {
    throw new BadRequestException(`Sección inválida: ${sectionId}`);
  }
  const user = await userModel.findById(userId);
  if (!user) {
    throw new NotFoundException("Usuario no encontrado");
  }

  const profile = user.profile ?? {};
  profile[sectionId] = {};

  const completedSections = (user.completedSections ?? []).filter(
    (s) => s !== sectionId,
  );

  const profileCompleted = REQUIRED_PROFILE_SECTIONS.every((s) =>
    completedSections.includes(s),
  );

  user.profile = profile;
  user.completedSections = completedSections;
  if (sectionId === "datos-personales") {
    user.identityVerified = false;
    user.identityVerifiedAt = undefined;
    user.identityVerification = undefined;
  }
  user.profileCompleted = profileCompleted;
  user.markModified("profile");

  return user.save();
}
