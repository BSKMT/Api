import {
  Injectable,
  CanActivate,
  ExecutionContext,
  ForbiddenException,
} from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import type { Request } from "express";
import { SUBROLES_KEY } from "../decorators/subroles.decorator";
import { UserRole, UserSubrole } from "../../users/schemas/user.schema";

interface AuthenticatedGestionRequest extends Request {
  user?: {
    userId: string;
    email?: string;
    role?: string;
    subrol?: string | null;
    adminPermissions?: string[];
    authPortal?: string;
  };
}

const FASCIA_ALLOWED_PORTALS = new Set<string>([
  "fascia",
  "console",
  "superadmin",
]);

function canonicalizeGestionPath(rawUrl = ""): string {
  const qIdx = rawUrl.indexOf("?");
  const pathPart = qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx);
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathPart);
  } catch {
    throw new ForbiddenException("Ruta de gestión inválida");
  }
  if (
    decoded.includes("\\") ||
    decoded.split("/").some((seg) => seg === "." || seg === "..")
  ) {
    throw new ForbiddenException("Ruta de gestión no permitida");
  }
  const normalized = decoded.replace(/\/+/g, "/").toLowerCase().trim();
  return normalized.length > 1 && normalized.endsWith("/")
    ? normalized.slice(0, -1)
    : normalized;
}

const SUBROLE_TO_ADMIN_MODULE: Record<string, string> = {
  [UserSubrole.LIDER_CURSOS]: "courses",
  [UserSubrole.GESTOR_CURSOS]: "courses",
  [UserSubrole.LIDER_EVENTOS]: "events",
  [UserSubrole.GESTOR_EVENTOS]: "events",
  [UserSubrole.LIDER_TIENDA]: "store",
  [UserSubrole.GESTOR_TIENDA]: "store",
  [UserSubrole.LIDER_ARPHA]: "arpha",
  [UserSubrole.GESTOR_CAMPO_ARPHA]: "arpha",
  [UserSubrole.GESTOR_MESA_ARPHA]: "arpha",
  [UserSubrole.LIDER_MEMBRESIAS]: "membership",
  [UserSubrole.GESTOR_MEMBRESIAS]: "membership",
  [UserSubrole.LIDER_ATENCION_MIEMBRO]: "support",
  [UserSubrole.GESTOR_ATENCION_MIEMBRO]: "support",
  [UserSubrole.LIDER_COMUNIDAD]: "support",
  [UserSubrole.LIDER_SEGUROS]: "insurance",
  [UserSubrole.GESTOR_SEGUROS]: "insurance",
};

@Injectable()
export class GestionGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  private authorizeAdmin(
    adminPermissions: string[] | undefined,
    requiredSubroles: (UserSubrole | string)[] | undefined,
    rawUrl = "",
  ): boolean {
    const adminPerms = Array.isArray(adminPermissions) ? adminPermissions : [];
    if (adminPerms.includes("*")) {
      return true;
    }
    if (!requiredSubroles || requiredSubroles.length === 0) {
      throw new ForbiddenException(
        "Acceso denegado: ruta de gestión sin subroles operativos definidos (Fail-Closed)",
      );
    }
    const cleanPath = canonicalizeGestionPath(rawUrl);
    const isGestionInsuranceRoute =
      cleanPath === "/api/gestion/insurance" ||
      cleanPath.startsWith("/api/gestion/insurance/");
    if (isGestionInsuranceRoute) {
      if (adminPerms.includes("insurance")) {
        return true;
      }
      throw new ForbiddenException(
        "Acceso denegado: tu rol de administrador requiere permiso 'insurance' para este módulo de gestión",
      );
    }
    const isGestionInventoryRoute =
      cleanPath === "/api/gestion/inventario" ||
      cleanPath.startsWith("/api/gestion/inventario/");
    const isGestionLogisticsRoute =
      cleanPath === "/api/gestion/logistics" ||
      cleanPath.startsWith("/api/gestion/logistics/");
    const hasPerm = requiredSubroles.some((reqSub) => {
      const mod = SUBROLE_TO_ADMIN_MODULE[reqSub];
      if (!mod) return false;
      if (adminPerms.includes(mod)) return true;
      return (
        (isGestionInventoryRoute || isGestionLogisticsRoute) &&
        mod === "store" &&
        adminPerms.includes("inventory")
      );
    });
    if (hasPerm) {
      return true;
    }
    throw new ForbiddenException(
      "Acceso denegado: tu rol de administrador no posee permisos para este módulo de gestión",
    );
  }

  canActivate(context: ExecutionContext): boolean {
    const requiredSubroles = this.reflector.getAllAndOverride<
      (UserSubrole | string)[]
    >(SUBROLES_KEY, [context.getHandler(), context.getClass()]);

    const request = context
      .switchToHttp()
      .getRequest<AuthenticatedGestionRequest>();

    if (request.method === "OPTIONS") {
      return true;
    }

    if (!request.user?.userId) {
      throw new ForbiddenException("Acceso denegado — sesión no autenticada");
    }

    if (
      !request.user.authPortal ||
      !FASCIA_ALLOWED_PORTALS.has(request.user.authPortal)
    ) {
      throw new ForbiddenException(
        "Acceso denegado: esta sesión no fue autenticada en un portal operativo o administrativo (3FA/4FA).",
      );
    }

    // Role 'superadmin' has unconditional complete access
    if (request.user.role === UserRole.SUPERADMIN) {
      return true;
    }

    // Role 'admin' has access if unrestricted or if permission matches required module
    if (request.user.role === UserRole.ADMIN) {
      return this.authorizeAdmin(
        request.user.adminPermissions,
        requiredSubroles,
        request.originalUrl || request.url || "",
      );
    }

    const userSubrole =
      typeof request.user.subrol === "string" ? request.user.subrol.trim() : "";

    // Fail-closed: require explicit @RequireSubroles metadata on GestionGuard routes
    if (!requiredSubroles || requiredSubroles.length === 0) {
      throw new ForbiddenException(
        "Acceso denegado: ruta de gestión sin subroles operativos definidos (Fail-Closed)",
      );
    }

    // Check if the user's subrole matches any required subrole
    if (!userSubrole || !requiredSubroles.includes(userSubrole)) {
      throw new ForbiddenException(
        "Acceso denegado: no tienes permisos para este módulo de gestión",
      );
    }

    return true;
  }
}
