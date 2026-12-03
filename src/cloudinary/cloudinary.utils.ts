import type { Request } from "express";
import { BadRequestException, ForbiddenException } from "@nestjs/common";
import {
  ALLOWED_CLOUDINARY_FOLDERS,
  ALLOWED_MIME_TYPES,
  ALLOWED_SIGNATURE_PARAMS,
  MAX_FILE_SIZE_BYTES,
  CloudinaryFolder,
} from "./cloudinary.constants";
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

const MAX_CLIENT_TAGS = 10;
const MAX_TAG_LENGTH = 40;
const SAFE_USER_ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;

export function sanitizeFolder(folder?: string): CloudinaryFolder {
  if (folder === undefined || folder === null) return "general";
  if (typeof folder !== "string") {
    throw new BadRequestException("Carpeta de destino inválida.");
  }
  const trimmed = folder.trim().toLowerCase();
  if (!trimmed) return "general";
  const cleaned = trimmed.startsWith("bskmt/") ? trimmed.slice(6) : trimmed;
  if (
    !/^[a-z0-9_-]+$/.test(cleaned) ||
    !(ALLOWED_CLOUDINARY_FOLDERS as readonly string[]).includes(cleaned)
  ) {
    throw new BadRequestException(
      "Carpeta de destino inválida o no permitida.",
    );
  }
  return cleaned as CloudinaryFolder;
}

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

const MAGIC_BYTES_MATCHERS: Record<string, (buf: Buffer) => boolean> = {
  "image/jpeg": (buf) =>
    buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff,
  "image/png": (buf) =>
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a,
  "image/gif": (buf) => {
    if (buf.length < 6) return false;
    const header = buf.subarray(0, 6).toString("ascii");
    return header === "GIF87a" || header === "GIF89a";
  },
  "image/webp": (buf) =>
    buf.length >= 12 &&
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP",
  "image/avif": (buf) => {
    if (buf.length < 12) return false;
    const boxType = buf.subarray(4, 8).toString("ascii");
    const brand = buf.subarray(8, 12).toString("ascii");
    return (
      boxType === "ftyp" && ["avif", "avis", "mif1", "msf1"].includes(brand)
    );
  },
  "application/pdf": (buf) =>
    buf.length >= 5 && buf.subarray(0, 5).toString("ascii") === "%PDF-",
};

export function validateFileMagicBytes(
  buffer: Buffer,
  mimetype?: string,
): void {
  if (!Buffer.isBuffer(buffer) || buffer.length < 3) {
    throw new BadRequestException(
      "El contenido binario del archivo es inválido o está vacío.",
    );
  }

  if (mimetype) {
    const normalizedMime = mimetype.toLowerCase().trim();
    const matcher = MAGIC_BYTES_MATCHERS[normalizedMime];
    if (!matcher?.(buffer)) {
      throw new BadRequestException(
        "El contenido binario del archivo (magic bytes) no coincide con el tipo MIME declarado.",
      );
    }
    return;
  }

  const matchesAny = Object.values(MAGIC_BYTES_MATCHERS).some((fn) =>
    fn(buffer),
  );
  if (!matchesAny) {
    throw new BadRequestException(
      "El contenido binario del archivo (magic bytes) no corresponde a un formato permitido.",
    );
  }
}

export function assertFolderAccess(
  folder: CloudinaryFolder,
  user?: { role?: string; subrol?: string | null; authPortal?: string },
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
  user?: { role?: string; subrol?: string | null; authPortal?: string },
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

export function sanitizeClientTags(rawTags?: string | string[]): string[] {
  let candidates: string[] = [];
  if (Array.isArray(rawTags)) {
    candidates = rawTags.filter((t): t is string => typeof t === "string");
  } else if (typeof rawTags === "string" && rawTags.trim()) {
    candidates = rawTags.split(",");
  }

  const sanitized: string[] = [];
  const seen = new Set<string>();
  for (const raw of candidates) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > MAX_TAG_LENGTH) continue;
    if (!/^[a-zA-Z0-9_-]+$/.test(trimmed)) continue;
    const lower = trimmed.toLowerCase();
    // Prevent clients from spoofing server-controlled ownership/system tags
    if (lower.startsWith("user_") || lower.startsWith("bsk_")) continue;
    if (!seen.has(lower)) {
      seen.add(lower);
      sanitized.push(trimmed);
      if (sanitized.length >= MAX_CLIENT_TAGS) break;
    }
  }
  return sanitized;
}

export function buildTagsAndMetadata(
  folder: string,
  rawTags?: string | string[],
  userId?: string,
): { tags: string[]; metadata: Record<string, string> } {
  const tags = sanitizeClientTags(rawTags);
  if (tags.length === 0) {
    tags.push("bskmt");
  }

  const safeUserId =
    typeof userId === "string" && SAFE_USER_ID_PATTERN.test(userId.trim())
      ? userId.trim()
      : undefined;

  if (safeUserId) {
    tags.push(`user_${safeUserId}`);
  }

  const metadata: Record<string, string> = {
    bsk_module: folder,
    ...(safeUserId ? { bsk_user_id: safeUserId } : {}),
  };

  return { tags, metadata };
}

function sanitizeSignatureTags(rawTags: unknown): string | undefined {
  if (typeof rawTags !== "string" && !Array.isArray(rawTags)) {
    return undefined;
  }
  const cleanTags = sanitizeClientTags(rawTags as string | string[]);
  return cleanTags.length > 0 ? cleanTags.join(",") : undefined;
}

function sanitizeSignaturePublicId(
  rawPublicId: unknown,
  user?: { role?: string; subrol?: string | null; authPortal?: string },
): string | undefined {
  if (
    typeof rawPublicId !== "string" ||
    !rawPublicId ||
    !isStaffUser(user?.role, user?.subrol, user?.authPortal)
  ) {
    return undefined;
  }
  const cleanPublicId = rawPublicId
    .replace(/[^a-zA-Z0-9_-]/g, "")
    .slice(0, 100);
  return cleanPublicId || undefined;
}

export function validateSignatureParams(
  rawParams: Record<string, unknown>,
  user?: { role?: string; subrol?: string | null; authPortal?: string },
): Record<string, unknown> {
  if (rawParams.overwrite === true || rawParams.overwrite === "true") {
    throw new BadRequestException(
      "El parámetro 'overwrite' no está permitido en firmas delegadas.",
    );
  }
  if (rawParams.notification_url) {
    throw new BadRequestException(
      "El parámetro 'notification_url' no está permitido en firmas delegadas.",
    );
  }

  const filtered: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(rawParams)) {
    if ((ALLOWED_SIGNATURE_PARAMS as readonly string[]).includes(key)) {
      filtered[key] = value;
    }
  }

  const rawFolder =
    typeof filtered.folder === "string" ? filtered.folder : undefined;
  const folderCategory = sanitizeFolder(rawFolder);

  assertFolderAccess(folderCategory, user);
  filtered.folder = `bskmt/${folderCategory}`;

  // Never trust client-supplied context or upload_preset; server derives them.
  delete filtered.context;
  delete filtered.upload_preset;

  const cleanTags = sanitizeSignatureTags(filtered.tags);
  if (cleanTags) {
    filtered.tags = cleanTags;
  } else {
    delete filtered.tags;
  }

  // Restrict custom public_id to staff; standard members always get unique_filename.
  const cleanPublicId = sanitizeSignaturePublicId(filtered.public_id, user);
  if (cleanPublicId) {
    filtered.public_id = cleanPublicId;
  } else {
    delete filtered.public_id;
  }

  return filtered;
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

export const fileUploadInterceptorOptions = {
  limits: { fileSize: MAX_FILE_SIZE_BYTES },
  fileFilter: (
    _req: unknown,
    file: Express.Multer.File,
    callback: (error: Error | null, acceptFile: boolean) => void,
  ) => {
    if (!ALLOWED_MIME_TYPES.includes(file.mimetype)) {
      callback(
        new BadRequestException(
          `Tipo de archivo no permitido: ${file.mimetype}. Formatos permitidos: JPG, PNG, WebP, AVIF, GIF, PDF`,
        ),
        false,
      );
      return;
    }
    callback(null, true);
  },
};
