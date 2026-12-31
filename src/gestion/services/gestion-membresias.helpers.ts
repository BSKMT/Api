import { BadRequestException, ForbiddenException } from "@nestjs/common";
import {
  UserDocument,
  UserRole,
  REQUIRED_PROFILE_SECTIONS,
  type IdentityVerification,
} from "../../users/schemas/user.schema";
import { isSectionValid } from "../../users/users-profile.helper";
import { ensureString } from "../../common/utils/sanitize-query.util";
import { mapDocumentType } from "../../profile/identity-verification-matcher";
import {
  normalizeRuntDocumentNumber,
  normalizeRuntDocumentType,
} from "../../verifik/verifik-runt.helpers";

export const MEMBERS_LIST_SELECT =
  "_id email role subrol membershipLevel membershipStartDate membershipExpiryDate profile.datos-personales.primerNombre profile.datos-personales.segundoNombre profile.datos-personales.primerApellido profile.datos-personales.segundoApellido profile.datos-personales.tipoDocumento profile.datos-personales.numeroDocumento profile.membresia-ecosistema.numeroMiembro identityVerified phone createdAt";

export const PENDING_VERIFICATIONS_SELECT =
  "_id email role subrol profile.datos-personales.primerNombre profile.datos-personales.segundoNombre profile.datos-personales.primerApellido profile.datos-personales.segundoApellido profile.datos-personales.tipoDocumento profile.datos-personales.numeroDocumento phone identityVerified createdAt";

export interface ManualKycDetails {
  primerNombre: string;
  primerApellido: string;
  fullName: string;
  docNumber: string;
  docType: string;
}

export function buildMemberScopeFilter(
  callerRole?: string,
): Record<string, unknown> {
  // AUD-H08 / AUD-M07: Exclude staff and superadmin accounts from membership gestor listings.
  if (callerRole === (UserRole.SUPERADMIN as string)) {
    return {
      role: {
        $in: [
          UserRole.USER,
          UserRole.MEMBER,
          UserRole.GESTOR,
          UserRole.ADMIN,
          UserRole.SUPERADMIN,
        ],
      },
    };
  }
  if (callerRole === (UserRole.ADMIN as string)) {
    return {
      role: { $in: [UserRole.USER, UserRole.MEMBER, UserRole.GESTOR] },
    };
  }
  return {
    role: { $in: [UserRole.USER, UserRole.MEMBER] },
    subrol: null,
  };
}

export function buildMembersListFilter(
  callerRole: string | undefined,
  search: unknown,
): Record<string, unknown> {
  const filter: Record<string, unknown> = buildMemberScopeFilter(callerRole);

  const safeSearch = ensureString(search);
  if (safeSearch) {
    const cleanSearch = safeSearch.trim().slice(0, 100);
    if (cleanSearch) {
      const searchRegex = new RegExp(
        cleanSearch.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`),
        "i",
      );
      filter.$or = [
        { email: searchRegex },
        { "profile.datos-personales.primerNombre": searchRegex },
        { "profile.datos-personales.primerApellido": searchRegex },
        { "profile.membresia-ecosistema.numeroMiembro": searchRegex },
      ];
    }
  }

  return filter;
}

export function assertEligibleForManualKyc(user: UserDocument): void {
  const targetRole = (user.role ?? "").toLowerCase();
  const isStaffAccount =
    targetRole === (UserRole.ADMIN as string) ||
    targetRole === (UserRole.SUPERADMIN as string) ||
    targetRole === (UserRole.GESTOR as string) ||
    Boolean(user.subrol);
  if (isStaffAccount) {
    throw new ForbiddenException(
      "No está permitido verificar manualmente cuentas administrativas o de colaboradores.",
    );
  }

  // AUD-H08: Reject already-verified, inactive, deletion-requested, or incomplete accounts.
  if (user.identityVerified) {
    throw new BadRequestException(
      "La identidad de este usuario ya se encuentra verificada.",
    );
  }
  if (user.isActive === false || user.accountDeletionRequested === true) {
    throw new BadRequestException(
      "No se puede verificar una cuenta inactiva o con eliminación solicitada.",
    );
  }
  if (!user.emailVerified) {
    throw new BadRequestException(
      "El usuario debe verificar primero su correo electrónico antes de la verificación manual.",
    );
  }
}

export function extractManualKycDetails(user: UserDocument): ManualKycDetails {
  const existingKyc = user.identityVerification;
  const personal = user.profile?.["datos-personales"] as
    Record<string, unknown> | undefined;
  const primerNombre = (personal?.primerNombre as string) || "";
  const primerApellido = (personal?.primerApellido as string) || "";
  const fullName =
    existingKyc?.fullName ||
    `${primerNombre} ${primerApellido}`.trim() ||
    "Verificado Manual";
  const rawDocType =
    existingKyc?.documentType || (personal?.tipoDocumento as string) || "CC";
  const docType =
    mapDocumentType(rawDocType) ?? normalizeRuntDocumentType(rawDocType);
  const rawDocNumber =
    existingKyc?.documentNumber || (personal?.numeroDocumento as string) || "";
  const docNumber = normalizeRuntDocumentNumber(docType, rawDocNumber);
  if (docNumber.length < 5) {
    throw new BadRequestException(
      "El usuario debe registrar primero un número de documento válido (mín. 5 caracteres) en Datos Personales antes de la verificación manual.",
    );
  }
  return { primerNombre, primerApellido, fullName, docNumber, docType };
}

export function buildManualKycRecord(
  existingKyc: IdentityVerification | null | undefined,
  details: ManualKycDetails,
  verifiedBy: string,
): IdentityVerification {
  return {
    documentType: details.docType,
    documentNumber: details.docNumber,
    fullName: details.fullName,
    firstName: existingKyc?.firstName ?? details.primerNombre ?? null,
    lastName: existingKyc?.lastName ?? details.primerApellido ?? null,
    dateOfBirth: existingKyc?.dateOfBirth ?? null,
    gender: existingKyc?.gender ?? null,
    documentStatus: existingKyc?.documentStatus ?? "VIGENTE",
    expirationDate: existingKyc?.expirationDate ?? null,
    verifikId: existingKyc?.verifikId ?? null,
    verifiedAt: new Date(),
    verifiedBy,
    verificationMethod: "manual_gestion",
  };
}

export function recomputeProfileSectionsForManualKyc(user: UserDocument): void {
  const profile = user.profile ?? {};
  let completedSections = [...(user.completedSections ?? [])];
  for (const section of REQUIRED_PROFILE_SECTIONS) {
    const secData = profile[section] ?? {};
    if (isSectionValid(section, secData, true)) {
      if (!completedSections.includes(section)) {
        completedSections.push(section);
      }
    } else {
      completedSections = completedSections.filter((s) => s !== section);
    }
  }
  user.completedSections = completedSections;
  user.profileCompleted = REQUIRED_PROFILE_SECTIONS.every((s) =>
    completedSections.includes(s),
  );
}
