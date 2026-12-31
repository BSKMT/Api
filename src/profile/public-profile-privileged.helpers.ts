import { buildGestorOperationalSection } from "./public-profile-gestor.helpers";
import {
  buildAdminSection,
  buildSuperadminSection,
  extractUserData,
  hasArphaPermission,
  type OperationalSection,
} from "./public-profile-sections.helpers";

export type {
  OperationalSection,
  UserProfileData,
} from "./public-profile-sections.helpers";

const PRIVILEGED_STAFF_PORTALS = new Set<string>([
  "fascia",
  "console",
  "superadmin",
]);
const PRIVILEGED_CONSOLE_PORTALS = new Set<string>(["console", "superadmin"]);
const PRIVILEGED_CONSOLE_ROLES = new Set<string>([
  "superadmin",
  "gerente",
  "admin",
]);
const FASCIA_OPS_PERMS = new Set<string>([
  "*",
  "users",
  "arpha",
  "events",
  "courses",
  "store",
  "membership",
  "support",
]);

function buildConsolePrivilegedSection(
  rawTarget: Record<string, unknown>,
  reqRole: string,
  adminPermissions: string[],
  isSerialized: boolean,
): OperationalSection | null {
  if (reqRole === "superadmin" || reqRole === "gerente") {
    const u = extractUserData(rawTarget, {
      includeSalud: true,
      includeLegal: true,
    });
    return buildSuperadminSection(u, rawTarget);
  }

  // H-06: Require explicit "users" or "*" permission (or a verified QR scan with operational permission)
  // before exposing administrative operational sections.
  const hasUsersPerm =
    adminPermissions.includes("*") || adminPermissions.includes("users");
  const hasArphaPerm = hasArphaPermission(adminPermissions);
  if (!hasUsersPerm && !(isSerialized && hasArphaPerm)) {
    return null;
  }
  const u = extractUserData(rawTarget, {
    includeSalud: hasArphaPerm,
    includeLegal: false,
  });
  return buildAdminSection(u, rawTarget, adminPermissions);
}

function buildFasciaAdminSection(
  rawTarget: Record<string, unknown>,
  reqRole: string,
  adminPermissions: string[],
): OperationalSection | null {
  if (reqRole === "superadmin" || reqRole === "gerente") {
    const u = extractUserData(rawTarget, {
      includeSalud: true,
      includeLegal: false,
    });
    return buildAdminSection(
      u,
      rawTarget,
      ["*"],
      "Gerencia en Campo (Modo Fascia 3FA)",
    );
  }

  if (reqRole !== "admin") {
    return null;
  }

  const hasAnyOpsPerm = adminPermissions.some((p) =>
    FASCIA_OPS_PERMS.has(p.toLowerCase()),
  );
  if (!hasAnyOpsPerm) {
    return null;
  }

  const u = extractUserData(rawTarget, {
    includeSalud: hasArphaPermission(adminPermissions),
    includeLegal: false,
  });
  return buildAdminSection(
    u,
    rawTarget,
    adminPermissions,
    "Administrador en Campo (Modo Fascia 3FA)",
  );
}

function buildGestorSectionIfSerialized(
  rawTarget: Record<string, unknown>,
  reqRole: string,
  reqSubrol: string,
  isSerialized: boolean,
): OperationalSection | null {
  // H-06: Gestor staff MUST present a scanned serialized QR token before decrypting
  // medical records or exposing home/dispatch addresses.
  if (!isSerialized || (reqRole !== "gestor" && !reqSubrol)) {
    return null;
  }
  const needsSalud = reqSubrol.includes("arpha");
  const needsLegal =
    reqSubrol.includes("evento") ||
    reqSubrol === "gestor_campo" ||
    reqSubrol.includes("curso") ||
    reqRole === "event-manager" ||
    reqRole === "road-captain";
  const u = extractUserData(rawTarget, {
    includeSalud: needsSalud,
    includeLegal: needsLegal,
  });
  return buildGestorOperationalSection(u, rawTarget, reqRole, reqSubrol);
}

export function buildPrivilegedSection(
  targetUser: unknown,
  requester: {
    userId: string;
    role: string;
    subrol?: string | null;
    adminPermissions?: string[];
    authPortal?: string;
  },
  isSerialized = false,
): OperationalSection | null {
  if (
    !requester.authPortal ||
    !PRIVILEGED_STAFF_PORTALS.has(requester.authPortal)
  ) {
    return null;
  }
  const hasConsolePortal = PRIVILEGED_CONSOLE_PORTALS.has(requester.authPortal);
  const reqRole = (requester.role ?? "").toLowerCase();
  const reqSubrol = (requester.subrol ?? "").toLowerCase();
  const adminPermissions = Array.isArray(requester.adminPermissions)
    ? requester.adminPermissions
    : [];
  const rawTarget = (targetUser ?? {}) as Record<string, unknown>;

  if (hasConsolePortal && PRIVILEGED_CONSOLE_ROLES.has(reqRole)) {
    return buildConsolePrivilegedSection(
      rawTarget,
      reqRole,
      adminPermissions,
      isSerialized,
    );
  }

  // PR.AA-05: Admin/superadmin sessions on 3FA Fascia ("Modo Campo") retain operational
  // QR-scan visibility (strictly requiring a physical serialized QR token and excluding
  // 4FA Console residential/legal/full-medical audit sections).
  if (requester.authPortal === "fascia" && isSerialized) {
    const fasciaAdminSection = buildFasciaAdminSection(
      rawTarget,
      reqRole,
      adminPermissions,
    );
    if (fasciaAdminSection) {
      return fasciaAdminSection;
    }
  }

  return buildGestorSectionIfSerialized(
    rawTarget,
    reqRole,
    reqSubrol,
    isSerialized,
  );
}
