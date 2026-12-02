import { randomInt } from "node:crypto";
import { Model } from "mongoose";
import { UserDocument } from "./schemas/user.schema";
import { normalizePhone } from "../profile/dto/verify-channel.dto";

export function getColombiaDate(): string {
  const now = new Date();
  const offset = now.getTimezoneOffset();
  const colombiaMs = now.getTime() + (offset + 300) * 60000;
  return new Date(colombiaMs).toISOString().split("T")[0];
}

/**
 * Generates a 10-digit official identification number according to the BSK specification:
 * - First 3 digits: always "901"
 * - Middle 3 digits: "411" for regular users (usuarios) or "412" for active members (miembros)
 * - Last 4 digits: random 4-digit unique number (0000-9999)
 * Format: 901411xxxx (user) / 901412xxxx (member)
 */
export async function generateOfficialNumber(
  userModel: Model<UserDocument>,
  isMember: boolean,
  fixedSuffix?: string,
): Promise<string> {
  const prefix = isMember ? "901412" : "901411";

  if (fixedSuffix && /^\d{4}$/.test(fixedSuffix)) {
    const candidate = `${prefix}${fixedSuffix}`;
    const exists = await userModel
      .findOne({ "profile.membresia-ecosistema.numeroMiembro": candidate })
      .lean();
    if (!exists) return candidate;
  }

  for (let attempt = 0; attempt < 50; attempt++) {
    const randomSuffix = String(randomInt(0, 10000)).padStart(4, "0");
    const candidate = `${prefix}${randomSuffix}`;
    const exists = await userModel
      .findOne({ "profile.membresia-ecosistema.numeroMiembro": candidate })
      .lean();
    if (!exists) return candidate;
  }

  const fallbackSuffix = String(Date.now() % 10000).padStart(4, "0");
  return `${prefix}${fallbackSuffix}`;
}

export function extractPhoneFromContacto(
  contacto: Record<string, unknown> | undefined,
): string | null {
  if (!contacto) return null;
  const tel =
    contacto["celular"] ??
    contacto["telefono"] ??
    contacto["whatsapp"] ??
    contacto["phone"];
  if (typeof tel === "string" && tel.trim()) return tel.trim();
  return null;
}

export function syncPhoneIfChanged(
  user: UserDocument,
  sanitizedData: Record<string, unknown>,
): void {
  const oldPhone = extractPhoneFromContacto(user.profile?.["contacto"]);
  const rawNewPhone = extractPhoneFromContacto(sanitizedData);
  const newPhone = rawNewPhone ? normalizePhone(rawNewPhone) : null;
  const normalizedOld = oldPhone ? normalizePhone(oldPhone) : null;
  const normalizedCurrentUserPhone = user.phone
    ? normalizePhone(user.phone)
    : null;

  const phoneChanged =
    Boolean(newPhone) &&
    (newPhone !== normalizedOld ||
      (Boolean(normalizedCurrentUserPhone) &&
        newPhone !== normalizedCurrentUserPhone));

  if (phoneChanged && newPhone) {
    user.phone = newPhone;
    user.phoneVerified = false;
    user.phoneVerifiedAt = null;
    user.pendingPhone = null;
    user.pendingPhoneVerificationId = null;
    if (typeof sanitizedData["celular"] === "string") {
      sanitizedData["celular"] = newPhone;
    }
  } else if (
    newPhone &&
    newPhone === normalizedOld &&
    user.phone !== newPhone
  ) {
    user.phone = newPhone;
  }
}

export const LEGAL_API_LOCKED_FIELDS = [
  "licenciaConduccionNumero",
  "licenciaConduccionCategoria",
  "licenciaVigencia",
  "licenciaRestricciones",
  "licenciaOrganismoTransito",
  "licenciaCategoriasActivas",
  "licenciaEstadoRunt",
  "licenciaVerificadaRunt",
  "licenciaVerificadaAt",
] as const;

export function clearOfficialDriverLicenseFields(user: UserDocument): void {
  const legal = user.profile?.["documentacion-legal"];
  if (legal && typeof legal === "object") {
    for (const field of LEGAL_API_LOCKED_FIELDS) {
      delete legal[field];
    }
  }
  if (Array.isArray(user.completedSections)) {
    user.completedSections = user.completedSections.filter(
      (s) => s !== "documentacion-legal",
    );
  }
}

export function resetIdentityIfDocumentChanged(
  user: UserDocument,
  sanitizedData: Record<string, unknown>,
): void {
  const personal = user.profile?.["datos-personales"] ?? {};
  const normalizeText = (v: unknown): string =>
    typeof v === "string" ? v.trim().replace(/\s+/g, " ").toLowerCase() : "";
  const normalizeNumber = (v: unknown): string =>
    typeof v === "string"
      ? v
          .trim()
          .toUpperCase()
          .replace(/[^A-Z0-9]/g, "")
      : "";

  const kycTextFields = [
    "tipoDocumento",
    "primerNombre",
    "segundoNombre",
    "primerApellido",
    "segundoApellido",
    "fechaNacimiento",
  ] as const;

  const docNumberChanged =
    "numeroDocumento" in sanitizedData &&
    normalizeNumber(sanitizedData.numeroDocumento) !==
      normalizeNumber(personal.numeroDocumento);

  const attestedFieldChanged = kycTextFields.some((field) => {
    if (!(field in sanitizedData)) return false;
    const oldVal = normalizeText(personal[field]);
    const newVal = normalizeText(sanitizedData[field]);
    return oldVal !== newVal;
  });

  if (docNumberChanged || attestedFieldChanged) {
    user.identityVerified = false;
    user.identityVerifiedAt = null;
    user.identityVerification = null;
    clearOfficialDriverLicenseFields(user);
  }
}
