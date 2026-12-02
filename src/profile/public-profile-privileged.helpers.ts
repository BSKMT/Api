import { str, num, computeMembershipStatus } from "./public-profile.helpers";
import { buildGestorOperationalSection } from "./public-profile-gestor.helpers";
import { decryptSensitiveField } from "../common/crypto/field-encryption.helper";

export interface OperationalSection {
  scope:
    | "gestor_eventos"
    | "gestor_arpha"
    | "gestor_cursos"
    | "gestor_tienda"
    | "gestor_membresias"
    | "admin"
    | "superadmin"
    | "gestor_general";
  roleLabel: string;
  data: Record<string, unknown>;
}

export interface UserProfileData {
  fullName: string;
  phone: string;
  personal: Record<string, unknown>;
  contacto: Record<string, unknown>;
  moto: Record<string, unknown>;
  salud: Record<string, unknown>;
  legal: Record<string, unknown>;
  membEco: Record<string, unknown>;
  membershipStatus: ReturnType<typeof computeMembershipStatus>;
  cuotasProgress: string;
}

function extractUserData(
  targetUser: Record<string, unknown>,
  options: { includeSalud: boolean; includeLegal: boolean },
): UserProfileData {
  const profile =
    (targetUser.profile as
      Record<string, Record<string, unknown>> | undefined) ?? {};
  const personal = profile["datos-personales"] ?? {};
  const contacto = profile["contacto"] ?? {};
  const moto = profile["motocicleta"] ?? {};
  const salud = options.includeSalud
    ? (decryptSensitiveField<Record<string, unknown>>(
        profile["salud-seguridad"],
      ) ?? {})
    : {};
  const legal = options.includeLegal
    ? (decryptSensitiveField<Record<string, unknown>>(
        profile["documentacion-legal"],
      ) ?? {})
    : {};
  const membEco = profile["membresia-ecosistema"] ?? {};

  const fullName = [
    str(personal, "primerNombre"),
    str(personal, "segundoNombre"),
    str(personal, "primerApellido"),
    str(personal, "segundoApellido"),
  ]
    .filter(Boolean)
    .join(" ");

  const phone = str(targetUser, "phone") || str(contacto, "celular");
  const membershipStatus = computeMembershipStatus(targetUser);
  const installmentsPaid = num(targetUser, "installmentsPaid") ?? 0;
  const installmentsTotal = num(targetUser, "installmentsTotal") ?? 12;
  const cuotasProgress = `${installmentsPaid} / ${installmentsTotal}`;

  return {
    fullName,
    phone,
    personal,
    contacto,
    moto,
    salud,
    legal,
    membEco,
    membershipStatus,
    cuotasProgress,
  };
}

function buildSuperadminSection(
  u: UserProfileData,
  targetUser: Record<string, unknown>,
): OperationalSection {
  return {
    scope: "superadmin",
    roleLabel: "Gerencia General (Acceso Integral 360°)",
    data: {
      identidad: {
        nombreCompleto: u.fullName,
        tipoDocumento: str(u.personal, "tipoDocumento"),
        numeroDocumento: str(u.personal, "numeroDocumento"),
        fechaNacimiento: str(u.personal, "fechaNacimiento"),
        genero: str(u.personal, "genero"),
        nacionalidad: str(u.personal, "nacionalidad"),
        email: targetUser.email,
        telefono: u.phone,
        identidadVerificada: targetUser.identityVerified ?? false,
        cuentaActiva: targetUser.isActive ?? true,
        perfilCompleto: targetUser.profileCompleted ?? false,
        consentimientoLegal: targetUser.legalConsentAccepted ?? false,
        fechaRegistro: (targetUser as { createdAt?: Date }).createdAt ?? null,
      },
      contactoYResidencia: {
        direccion: str(u.contacto, "direccionResidencia"),
        barrio: str(u.contacto, "barrio"),
        ciudad: str(u.contacto, "ciudad"),
        departamento: str(u.contacto, "departamento"),
        codigoPostal: str(u.contacto, "codigoPostal"),
      },
      emergencia: {
        contactoPrincipal: {
          nombre: str(u.contacto, "contactoEmergenciaNombre"),
          parentesco: str(u.contacto, "contactoEmergenciaParentesco"),
          telefono: str(u.contacto, "contactoEmergenciaTelefono"),
        },
        contactoSecundario: {
          nombre: str(u.contacto, "contactoEmergencia2Nombre"),
          telefono: str(u.contacto, "contactoEmergencia2Telefono"),
        },
      },
      vehiculoPrincipal: {
        placa: str(u.moto, "placaMoto"),
        marca: str(u.moto, "marcaMoto"),
        linea: str(u.moto, "lineaMoto"),
        cilindraje: num(u.moto, "cilindraje"),
        modelo: num(u.moto, "anioMoto"),
        color: str(u.moto, "colorMoto"),
        tipo: str(u.moto, "tipoMoto"),
        soatVigencia: str(u.moto, "soatVigencia"),
        tecnomecanicaVigencia: str(u.moto, "tecnomecanicaVigencia"),
      },
      saludArpha: {
        grupoSanguineo: str(u.salud, "grupoSanguineo"),
        eps: str(u.salud, "eps"),
        alergias: str(u.salud, "alergias") || "Ninguna reportada",
        enfermedadesCronicas:
          str(u.salud, "enfermedadesCronicas") || "Ninguna reportada",
        medicamentosActuales:
          str(u.salud, "medicamentosActuales") || "Ninguno reportado",
        cirugiasPrevias: str(u.salud, "cirugiasPrevias") || "Ninguna",
        discapacidad: str(u.salud, "discapacidad") || "Ninguna",
        donanteOrganos: str(u.salud, "donanteOrganos"),
        medicoTratanteNombre: str(u.salud, "medicoTratanteNombre"),
        medicoTratanteTelefono: str(u.salud, "medicoTratanteTelefono"),
      },
      documentacionLegal: {
        licenciaCategoria: str(u.legal, "licenciaConduccionCategoria"),
        licenciaNumero: str(u.legal, "licenciaConduccionNumero"),
        licenciaVigencia: str(u.legal, "licenciaVigencia"),
        licenciaRestricciones: str(u.legal, "licenciaRestricciones"),
        poseeSeguroMoto: str(u.legal, "poseeSeguroMoto"),
      },
      membresiaAudit: {
        numeroMiembro: str(u.membEco, "numeroMiembro"),
        nivel: targetUser.membershipLevel ?? null,
        estado: u.membershipStatus.status,
        esValida: u.membershipStatus.isValid,
        fechaInicio: targetUser.membershipStartDate ?? null,
        fechaVencimiento: targetUser.membershipExpiryDate ?? null,
        planPago: targetUser.membershipPaymentPlan ?? null,
        cuotas: u.cuotasProgress,
      },
    },
  };
}

function hasArphaPermission(adminPermissions: string[]): boolean {
  return (
    adminPermissions.includes("*") ||
    adminPermissions.includes("arpha") ||
    adminPermissions.includes("events")
  );
}

const IDENTITY_PII_PERMS = new Set<string>([
  "*",
  "users",
  "membership",
  "arpha",
  "events",
  "courses",
]);

function hasIdentityPiiPermission(adminPermissions: string[]): boolean {
  return adminPermissions.some((p) =>
    IDENTITY_PII_PERMS.has(p.toLowerCase().trim()),
  );
}

function buildAdminSection(
  u: UserProfileData,
  targetUser: Record<string, unknown>,
  adminPermissions: string[],
  roleLabel = "Administrador de Consola BSK",
): OperationalSection {
  const hasArphaPerm = hasArphaPermission(adminPermissions);
  const hasIdentityPerm = hasIdentityPiiPermission(adminPermissions);

  return {
    scope: "admin",
    roleLabel,
    data: {
      identidad: {
        nombreCompleto: u.fullName,
        ...(hasIdentityPerm
          ? {
              tipoDocumento: str(u.personal, "tipoDocumento"),
              numeroDocumento: str(u.personal, "numeroDocumento"),
            }
          : {}),
        email: targetUser.email,
        telefono: u.phone,
        identidadVerificada: targetUser.identityVerified ?? false,
        cuentaActiva: targetUser.isActive ?? true,
        perfilCompleto: targetUser.profileCompleted ?? false,
      },
      ...(hasIdentityPerm
        ? {
            contactoEmergencia: {
              nombre: str(u.contacto, "contactoEmergenciaNombre"),
              parentesco: str(u.contacto, "contactoEmergenciaParentesco"),
              telefono: str(u.contacto, "contactoEmergenciaTelefono"),
            },
            vehiculo: {
              placa: str(u.moto, "placaMoto"),
              marca: str(u.moto, "marcaMoto"),
              linea: str(u.moto, "lineaMoto"),
              cilindraje: num(u.moto, "cilindraje"),
            },
          }
        : {}),
      membresia: {
        numeroMiembro: str(u.membEco, "numeroMiembro"),
        nivel: targetUser.membershipLevel ?? null,
        estado: u.membershipStatus.status,
        fechaVencimiento: targetUser.membershipExpiryDate ?? null,
        cuotas: u.cuotasProgress,
      },
      ...(hasArphaPerm
        ? {
            saludArphaBasica: {
              grupoSanguineo: str(u.salud, "grupoSanguineo"),
              eps: str(u.salud, "eps"),
              alergias: str(u.salud, "alergias") || "Ninguna reportada",
            },
          }
        : {}),
    },
  };
}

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
