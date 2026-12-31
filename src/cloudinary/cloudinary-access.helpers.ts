import type { Request } from "express";
import { ForbiddenException } from "@nestjs/common";
import { CloudinaryFolder } from "./cloudinary.constants";
import { UserSubrole } from "../users/schemas/user.schema";

export interface AuthenticatedRequest extends Request {
  user?: {
    userId?: string;
    role?: string;
    subrol?: string | null;
    adminPermissions?: string[];
    authPortal?: string;
  };
}

export interface CloudinaryUserContext {
  role?: string;
  subrol?: string | null;
  authPortal?: string;
}

const STAFF_PORTALS = new Set<string>(["fascia", "console", "superadmin"]);
const CONSOLE_PORTALS = new Set<string>(["console", "superadmin"]);

export const RESTRICTED_CATALOG_FOLDERS: readonly CloudinaryFolder[] = [
  "products",
  "events",
  "courses",
  "documents",
  "arpha",
  "general",
];

const PDF_ALLOWED_FOLDERS = new Set<CloudinaryFolder>([
  "documents",
  "courses",
  "events",
  "arpha",
  "general",
]);

export const STAFF_ROLES: readonly string[] = [
  "admin",
  "superadmin",
  "event-manager",
  "moderator",
  "road-captain",
  "gestor",
  "community_manager",
];

export const STAFF_SUBROLES: readonly string[] = Object.values(UserSubrole);

export function isAdminOrSuperAdmin(
  role?: string,
  authPortal?: string,
): boolean {
  if (!role || !authPortal || !CONSOLE_PORTALS.has(authPortal)) return false;
  const normalized = role.toLowerCase().trim();
  return normalized === "admin" || normalized === "superadmin";
}

export function isStaffUser(
  role?: string,
  subrol?: string | null,
  authPortal?: string,
): boolean {
  if (!authPortal || !STAFF_PORTALS.has(authPortal)) {
    return false;
  }
  if (role) {
    const normalized = role.toLowerCase().trim();
    if (STAFF_ROLES.includes(normalized)) return true;
  }
  if (subrol) {
    const normalizedSub = subrol.toLowerCase().trim();
    if (STAFF_SUBROLES.includes(normalizedSub)) return true;
  }
  return false;
}

export function assertFolderAccess(
  folder: CloudinaryFolder,
  user?: CloudinaryUserContext,
): void {
  if (
    RESTRICTED_CATALOG_FOLDERS.includes(folder) &&
    !isStaffUser(user?.role, user?.subrol, user?.authPortal)
  ) {
    throw new ForbiddenException(
      `No tienes permisos para subir archivos a la carpeta '${folder}'. Las subidas de usuarios estándar se restringen a 'avatars' y 'garage'.`,
    );
  }
}

export function assertPdfAllowedForFolder(
  folder: CloudinaryFolder,
  mimetype: string | undefined,
  user?: CloudinaryUserContext,
): void {
  if (mimetype?.toLowerCase().trim() !== "application/pdf") {
    return;
  }
  if (
    !PDF_ALLOWED_FOLDERS.has(folder) ||
    !isStaffUser(user?.role, user?.subrol, user?.authPortal)
  ) {
    throw new ForbiddenException(
      "La carga de documentos PDF está restringida a personal autorizado en carpetas de documentos.",
    );
  }
}

const FOLDER_TO_ADMIN_PERMISSION: Record<string, string> = {
  products: "shop",
  events: "events",
  courses: "courses",
  arpha: "arpha",
  avatars: "users",
  garage: "users",
  documents: "users",
  profiles: "users",
  users: "users",
  contracts: "settings",
  legal: "settings",
  general: "settings",
};

const FOLDER_TO_STAFF_SUBROLES: Record<string, readonly string[]> = {
  products: [UserSubrole.LIDER_TIENDA, UserSubrole.GESTOR_TIENDA],
  events: [UserSubrole.LIDER_EVENTOS, UserSubrole.GESTOR_EVENTOS],
  courses: [UserSubrole.LIDER_CURSOS, UserSubrole.GESTOR_CURSOS],
  arpha: [
    UserSubrole.LIDER_ARPHA,
    UserSubrole.GESTOR_CAMPO_ARPHA,
    UserSubrole.GESTOR_MESA_ARPHA,
  ],
  avatars: [UserSubrole.LIDER_MEMBRESIAS, UserSubrole.GESTOR_MEMBRESIAS],
  garage: [UserSubrole.LIDER_MEMBRESIAS, UserSubrole.GESTOR_MEMBRESIAS],
};

const FOLDER_TO_STAFF_ROLES: Record<string, readonly string[]> = {
  events: ["event-manager", "road-captain"],
  avatars: ["moderator", "community_manager"],
  garage: ["moderator", "community_manager"],
};

const ADMIN_ONLY_DELETE_FOLDERS = new Set<string>([
  "documents",
  "profiles",
  "users",
  "contracts",
  "legal",
  "general",
]);

export function assertDeleteAssetPermission(
  resolvedPublicId: string,
  user?: AuthenticatedRequest["user"],
): void {
  if (!isStaffUser(user?.role, user?.subrol, user?.authPortal)) {
    throw new ForbiddenException(
      "No tienes permisos suficientes para eliminar archivos de Cloudinary. Operación restringida a sesiones administrativas/operativas (3FA/4FA).",
    );
  }

  const folderSegment = resolvedPublicId.split("/")[1]?.toLowerCase() ?? "";
  const normalizedRole =
    typeof user?.role === "string" ? user.role.toLowerCase().trim() : "";

  if (isAdminOrSuperAdmin(normalizedRole, user?.authPortal)) {
    if (normalizedRole === "superadmin") {
      return;
    }
    const perms = Array.isArray(user?.adminPermissions)
      ? user.adminPermissions
      : [];
    if (perms.includes("*")) {
      return;
    }
    const requiredPerm = FOLDER_TO_ADMIN_PERMISSION[folderSegment];
    if (!requiredPerm || !perms.includes(requiredPerm)) {
      throw new ForbiddenException(
        "No tienes permisos administrativos de módulo para eliminar archivos en esta carpeta.",
      );
    }
    return;
  }

  if (
    ADMIN_ONLY_DELETE_FOLDERS.has(folderSegment) ||
    !FOLDER_TO_STAFF_SUBROLES[folderSegment]
  ) {
    throw new ForbiddenException(
      "Solo Administradores o Superadministradores pueden eliminar este tipo de recurso en Cloudinary.",
    );
  }

  const normalizedSubrol =
    typeof user?.subrol === "string" ? user.subrol.toLowerCase().trim() : "";
  const allowedSubroles = FOLDER_TO_STAFF_SUBROLES[folderSegment] ?? [];
  const allowedRoles = FOLDER_TO_STAFF_ROLES[folderSegment] ?? [];
  if (
    !allowedSubroles.includes(normalizedSubrol) &&
    !allowedRoles.includes(normalizedRole)
  ) {
    throw new ForbiddenException(
      "Tu rol operativo no tiene permisos para eliminar recursos en esta carpeta.",
    );
  }
}
