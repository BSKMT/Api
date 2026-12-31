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
import {
  applySectionToProfile,
  getCertifiedOptionalPersonalFields,
  hasOfficialLicenseConsultation,
  isSectionValid,
  mergePreservedFields,
} from "./users-profile-merge.helper";

export {
  SECTION_REQUIRED_FIELDS,
  getCertifiedOptionalPersonalFields,
  isSectionValid,
  type CertifiedIdentitySnapshot,
} from "./users-profile-merge.helper";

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
