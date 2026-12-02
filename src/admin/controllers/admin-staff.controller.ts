import {
  Controller,
  Post,
  Get,
  Body,
  Req,
  UseGuards,
  HttpCode,
  HttpStatus,
} from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import type { Request } from "express";
import { SessionGuard } from "../../auth/session.guard";
import { RolesGuard, SuperAdminGuard } from "../../common/guards";
import { Roles, Role } from "../../common/decorators";
import { ContractorManagementService } from "../services/contractor-management.service";
import {
  CreateCollaboratorDto,
  CreateAdministratorDto,
  CreateSuperAdminDto,
} from "../dto/contractor-management.dto";

interface AuthenticatedUserRequest extends Request {
  user: {
    userId: string;
    email: string;
    role: string;
    subrol?: string | null;
  };
}

@Controller("admin/staff")
export class AdminStaffController {
  constructor(
    private readonly contractorService: ContractorManagementService,
  ) {}

  /**
   * Registro de Gestor de BSK Fascia (Campo u Oficina / panel.bskmt.com).
   * Permitido para Administradores (ej. Gerente de Talento Humano) y Superadministradores.
   */
  @Post("collaborators")
  @UseGuards(SessionGuard, RolesGuard)
  @Roles(Role.ADMIN, Role.SUPERADMIN)
  @Throttle({ default: { ttl: 60000, limit: 5 } })
  @HttpCode(HttpStatus.CREATED)
  async createCollaborator(
    @Body() dto: CreateCollaboratorDto,
    @Req() req: AuthenticatedUserRequest,
  ) {
    return this.contractorService.createCollaborator(dto, req.user.userId);
  }

  @Post("gestores")
  @UseGuards(SessionGuard, RolesGuard)
  @Roles(Role.ADMIN, Role.SUPERADMIN)
  @Throttle({ default: { ttl: 60000, limit: 5 } })
  @HttpCode(HttpStatus.CREATED)
  async createGestor(
    @Body() dto: CreateCollaboratorDto,
    @Req() req: AuthenticatedUserRequest,
  ) {
    return this.contractorService.createCollaborator(dto, req.user.userId);
  }

  /**
   * Lista todos los gestores de operaciones (campo y oficina).
   */
  @Get("collaborators")
  @UseGuards(SessionGuard, RolesGuard)
  @Roles(Role.ADMIN, Role.SUPERADMIN)
  async listCollaborators(@Req() req: AuthenticatedUserRequest) {
    return this.contractorService.listCollaborators(req.user.role);
  }

  @Get("gestores")
  @UseGuards(SessionGuard, RolesGuard)
  @Roles(Role.ADMIN, Role.SUPERADMIN)
  async listGestores(@Req() req: AuthenticatedUserRequest) {
    return this.contractorService.listCollaborators(req.user.role);
  }

  /**
   * Registro de Administrador Ejecutivo para BSK Console.
   * EXCLUSIVO: Solo un Superadministrador puede crear administradores.
   */
  @Post("administrators")
  @UseGuards(SessionGuard, SuperAdminGuard)
  @Throttle({ default: { ttl: 60000, limit: 5 } })
  @HttpCode(HttpStatus.CREATED)
  async createAdministrator(
    @Body() dto: CreateAdministratorDto,
    @Req() req: AuthenticatedUserRequest,
  ) {
    return this.contractorService.createAdministrator(dto, req.user.userId);
  }

  /**
   * Lista todos los administradores ejecutivos.
   */
  @Get("administrators")
  @UseGuards(SessionGuard, RolesGuard)
  @Roles(Role.ADMIN, Role.SUPERADMIN)
  async listAdministrators(@Req() req: AuthenticatedUserRequest) {
    return this.contractorService.listAdministrators(req.user.role);
  }

  /**
   * Lista todos los superadministradores (Owners).
   * EXCLUSIVO: Solo un Superadministrador puede consultar la lista de superadministradores.
   */
  @Get("superadmins")
  @UseGuards(SessionGuard, SuperAdminGuard)
  async listSuperAdmins() {
    return this.contractorService.listSuperAdmins();
  }

  /**
   * Registro de nuevo Superadministrador para BSK Superadmin (New-BSKMT).
   * EXCLUSIVO: Solo un Superadministrador puede registrar a otro Superadministrador.
   */
  @Post("superadmins")
  @UseGuards(SessionGuard, SuperAdminGuard)
  @Throttle({ default: { ttl: 60000, limit: 5 } })
  @HttpCode(HttpStatus.CREATED)
  async createSuperAdmin(
    @Body() dto: CreateSuperAdminDto,
    @Req() req: AuthenticatedUserRequest,
  ) {
    return this.contractorService.createSuperAdmin(dto, req.user.userId);
  }
}
