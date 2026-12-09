import { randomUUID } from "node:crypto";
import {
  Injectable,
  Logger,
  ConflictException,
  Optional,
} from "@nestjs/common";
import { InjectModel } from "@nestjs/mongoose";
import { Model } from "mongoose";
import { User, UserDocument, UserRole } from "../../users/schemas/user.schema";
import { UserSubrole } from "../../users/schemas/user-subdocuments.schema";
import {
  CreateCollaboratorDto,
  CreateAdministratorDto,
  CreateSuperAdminDto,
} from "../dto/contractor-management.dto";
import { normalizeStaffPayload } from "./contractor-payload.helpers";
import { provisionStaffUser } from "./contractor-provision.helpers";
import { BirdContactService } from "../../bird/bird-contact.service";
import {
  AuditSeverity,
  SecurityAuditService,
} from "../../common/audit/security-audit.service";

@Injectable()
export class ContractorManagementService {
  private readonly logger = new Logger(ContractorManagementService.name);

  constructor(
    @InjectModel(User.name) private readonly userModel: Model<UserDocument>,
    @Optional() private readonly birdContactService?: BirdContactService,
    @Optional() private readonly securityAudit?: SecurityAuditService,
  ) {}

  private emitStaffAudit(
    eventType: string,
    severity: AuditSeverity,
    creatorUserId: string,
    path: string,
    details: Record<string, unknown>,
  ): void {
    void this.securityAudit?.recordEvent({
      requestId: randomUUID(),
      eventType,
      severity,
      clientIp: "staff-provisioning",
      method: "POST",
      path,
      statusCode: 201,
      userId: creatorUserId || null,
      details,
    });
  }

  private async ensureEmailNotRegistered(email: string) {
    const existingUser = await this.userModel.findOne({ email }).lean();
    if (existingUser) {
      throw new ConflictException(
        `El correo institucional o corporativo ${email} ya se encuentra registrado.`,
      );
    }
  }

  /**
   * Crea un Gestor / Colaborador de BSK Fascia con datos de contratista y credenciales.
   */
  async createCollaborator(dto: CreateCollaboratorDto, creatorUserId: string) {
    const norm = normalizeStaffPayload(
      dto,
      "Gestor de Operaciones en Campo",
      "Operaciones de Campo",
    );
    await this.ensureEmailNotRegistered(norm.email);

    const subrol = dto.subrol || UserSubrole.GESTOR_CAMPO;
    const collaborator = await provisionStaffUser({
      userModel: this.userModel,
      norm,
      role: UserRole.GESTOR,
      subrol,
      assignedBranchId: dto.assignedBranchId ?? null,
      assignedBranchName: dto.assignedBranchName ?? null,
      tipoContrato: dto.tipoContrato || "Contrato de Prestación de Servicios",
      creatorUserId,
      logger: this.logger,
      birdContactService: this.birdContactService,
    });

    this.emitStaffAudit(
      "STAFF_COLLABORATOR_CREATED",
      AuditSeverity.INFO,
      creatorUserId,
      "/api/admin/staff/collaborators",
      {
        targetRole: UserRole.GESTOR,
        subrol,
        assignedBranchId: dto.assignedBranchId ?? null,
      },
    );

    return {
      message: "Gestor de operaciones (campo/oficina) registrado exitosamente.",
      collaborator,
    };
  }

  /**
   * Crea un Administrador de BSK Console con datos de contratista y permisos asignados.
   */
  async createAdministrator(
    dto: CreateAdministratorDto,
    creatorUserId: string,
  ) {
    const norm = normalizeStaffPayload(
      dto,
      "Administrador Ejecutivo",
      "Administración Central",
    );
    await this.ensureEmailNotRegistered(norm.email);

    const subrol =
      dto.subrol ??
      (dto.role && dto.role !== (UserRole.ADMIN as string) ? dto.role : null);
    const adminPermissions = Array.isArray(dto.adminPermissions)
      ? dto.adminPermissions
      : [];

    const staff = await provisionStaffUser({
      userModel: this.userModel,
      norm,
      role: UserRole.ADMIN,
      subrol,
      adminPermissions,
      assignedBranchId: dto.assignedBranchId ?? null,
      assignedBranchName: dto.assignedBranchName ?? null,
      tipoContrato: "Contrato Laboral / Directivo BSKMT",
      creatorUserId,
      logger: this.logger,
      birdContactService: this.birdContactService,
    });

    this.emitStaffAudit(
      "STAFF_ADMINISTRATOR_CREATED",
      AuditSeverity.WARN,
      creatorUserId,
      "/api/admin/staff/administrators",
      {
        targetRole: UserRole.ADMIN,
        subrol,
        adminPermissions,
        assignedBranchId: dto.assignedBranchId ?? null,
      },
    );

    return {
      message: "Administrador ejecutivo registrado exitosamente.",
      administrator: {
        ...staff,
        area: norm.area,
        adminPermissions,
      },
    };
  }

  /**
   * Crea un Superadministrador (Owner / New-BSKMT).
   */
  async createSuperAdmin(dto: CreateSuperAdminDto, creatorUserId: string) {
    const norm = normalizeStaffPayload(
      dto,
      "Superadministrador General / Propietario",
      "Dirección General / Presidencia",
    );
    await this.ensureEmailNotRegistered(norm.email);

    const superadmin = await provisionStaffUser({
      userModel: this.userModel,
      norm,
      role: UserRole.SUPERADMIN,
      tipoContrato: "Propietario / Socio Fundador",
      creatorUserId,
      logger: this.logger,
      birdContactService: this.birdContactService,
    });

    this.emitStaffAudit(
      "STAFF_SUPERADMIN_CREATED",
      AuditSeverity.WARN,
      creatorUserId,
      "/api/admin/staff/superadmins",
      {
        targetRole: UserRole.SUPERADMIN,
      },
    );

    return {
      message: "Superadministrador registrado exitosamente.",
      superadmin,
    };
  }

  private sanitizeContractorInfo(
    info?: Record<string, unknown> | null,
  ): Record<string, unknown> | null {
    if (!info) return null;
    const {
      bloodType: _bloodType,
      emergencyContactName: _emergencyContactName,
      emergencyContactPhone: _emergencyContactPhone,
      address: _address,
      ...safeInfo
    } = info;
    return {
      ...safeInfo,
      position: safeInfo.position ?? safeInfo.cargo ?? undefined,
      department: safeInfo.department ?? safeInfo.area ?? undefined,
    };
  }

  private formatStaffRecord(
    user: Record<string, unknown>,
    options: { omitPeerAdminMeta?: boolean } = {},
  ) {
    const info =
      (user.contractorInfo as Record<string, unknown> | null | undefined) ??
      undefined;
    const profile = user.profile as
      Record<string, Record<string, unknown>> | undefined;
    const personal = profile?.["datos-personales"];
    const membershipEco = profile?.["membresia-ecosistema"];

    const contractorName = [info?.nombres, info?.apellidos]
      .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
      .join(" ")
      .trim();
    const profileName = [personal?.primerNombre, personal?.primerApellido]
      .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
      .join(" ")
      .trim();
    const email = typeof user.email === "string" ? user.email : "";
    const resolvedName =
      contractorName || profileName || email.split("@")[0] || "Staff BSKMT";

    const normalizedInfo = this.sanitizeContractorInfo(info);

    let internalCode: string | undefined;
    if (typeof user.internalCode === "string" && user.internalCode.trim()) {
      internalCode = user.internalCode;
    } else if (typeof membershipEco?.numeroMiembro === "string") {
      internalCode = membershipEco.numeroMiembro;
    }

    const baseRecord: Record<string, unknown> = {
      _id: user._id,
      name: resolvedName,
      email: user.email,
      role: user.role,
      subrol: user.subrol ?? null,
      assignedBranchId: user.assignedBranchId ?? null,
      assignedBranchName: user.assignedBranchName ?? null,
      internalCode,
      contractorInfo: normalizedInfo,
      isActive: user.isActive,
      createdAt: user.createdAt,
    };

    if (!options.omitPeerAdminMeta) {
      baseRecord.username = user.username;
      baseRecord.adminPermissions = user.adminPermissions;
    }

    return baseRecord;
  }

  /**
   * Lista todos los colaboradores/contratistas de gestión (Fascia).
   * H-07: Nunca expone cuentas SUPERADMIN a llamadores no-superadmin.
   */
  async listCollaborators(callerRole?: string) {
    const isSuperAdmin =
      (callerRole || "").toLowerCase() === String(UserRole.SUPERADMIN);
    const filter: Record<string, unknown> = {
      $or: [
        { role: UserRole.GESTOR },
        { subrol: { $regex: /^(gestor_|lider_)/i } },
      ],
    };
    if (!isSuperAdmin) {
      filter.role = { $ne: UserRole.SUPERADMIN };
    }
    const users = await this.userModel
      .find(filter)
      .select(
        "email username role subrol assignedBranchId assignedBranchName contractorInfo profile.datos-personales profile.membresia-ecosistema isActive createdAt",
      )
      .sort({ createdAt: -1 })
      .limit(500)
      .lean();
    return users.map((u) =>
      this.formatStaffRecord(u as unknown as Record<string, unknown>),
    );
  }

  /**
   * Lista todos los administradores ejecutivos (y superadministradores solo si el llamador es SUPERADMIN).
   */
  async listAdministrators(callerRole?: string) {
    const isSuperAdmin =
      (callerRole || "").toLowerCase() === String(UserRole.SUPERADMIN);
    const selectFields = isSuperAdmin
      ? "email username role subrol assignedBranchId assignedBranchName adminPermissions contractorInfo profile.datos-personales profile.membresia-ecosistema isActive createdAt"
      : "email role subrol assignedBranchId assignedBranchName contractorInfo profile.datos-personales profile.membresia-ecosistema isActive createdAt";
    const users = await this.userModel
      .find({
        role: isSuperAdmin
          ? { $in: [UserRole.ADMIN, UserRole.SUPERADMIN] }
          : UserRole.ADMIN,
      })
      .select(selectFields)
      .sort({ createdAt: -1 })
      .limit(500)
      .lean();
    return users.map((u) =>
      this.formatStaffRecord(u as unknown as Record<string, unknown>, {
        omitPeerAdminMeta: !isSuperAdmin,
      }),
    );
  }

  /**
   * Lista todos los superadministradores.
   */
  async listSuperAdmins() {
    const users = await this.userModel
      .find({
        role: UserRole.SUPERADMIN,
      })
      .select(
        "email username role subrol adminPermissions contractorInfo profile.datos-personales profile.membresia-ecosistema isActive createdAt",
      )
      .sort({ createdAt: -1 })
      .limit(500)
      .lean();
    return users.map((u) =>
      this.formatStaffRecord(u as unknown as Record<string, unknown>),
    );
  }
}
