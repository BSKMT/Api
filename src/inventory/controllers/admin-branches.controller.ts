import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
  UseGuards,
} from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import type { Request } from "express";
import { SessionGuard } from "../../auth/session.guard";
import { RolesGuard } from "../../common/guards/roles.guard";
import { Role, Roles } from "../../common/decorators";
import { ParseObjectIdPipe } from "../../common/pipes/parse-object-id.pipe";
import { InventoryBranchesService } from "../inventory-branches.service";
import { CreateBranchDto, UpdateBranchDto } from "../dto/inventory.dto";

interface AuthenticatedBranchAdminUser {
  userId: string;
  email?: string;
  name?: string | null;
  role?: string;
  adminPermissions?: string[];
  assignedBranchId?: string | null;
}

interface AuthenticatedRequest extends Request {
  user: AuthenticatedBranchAdminUser;
}

function getScopedBranchId(user: AuthenticatedBranchAdminUser): string | null {
  if (user.role === (Role.SUPERADMIN as string)) return null;
  const perms = Array.isArray(user.adminPermissions)
    ? user.adminPermissions
    : [];
  if (perms.includes("*")) return null;
  const assigned = user.assignedBranchId?.trim();
  return assigned || null;
}

function assertUnrestrictedBranchAdmin(
  user: AuthenticatedBranchAdminUser,
  action: string,
): void {
  if (getScopedBranchId(user)) {
    throw new ForbiddenException(
      `Tu cuenta está restringida a su sucursal asignada y no puede ${action}.`,
    );
  }
}

async function assertCanUpdateBranch(
  branchesService: InventoryBranchesService,
  user: AuthenticatedBranchAdminUser,
  branchId: string,
  dto: UpdateBranchDto,
): Promise<void> {
  const scopedBranchId = getScopedBranchId(user);
  if (!scopedBranchId) return;
  if (branchId !== scopedBranchId) {
    throw new ForbiddenException(
      "Tu cuenta está restringida a su sucursal asignada.",
    );
  }
  if (dto.isDefault === undefined && dto.status === undefined) {
    return;
  }
  const current = await branchesService.getBranchById(branchId);
  const changesDefault =
    dto.isDefault !== undefined && dto.isDefault !== Boolean(current.isDefault);
  const changesStatus =
    dto.status !== undefined && dto.status !== current.status;
  if (changesDefault || changesStatus) {
    throw new ForbiddenException(
      "Solo un administrador sin restricción de sucursal puede cambiar la sucursal predeterminada o el estado global.",
    );
  }
}

@Controller("admin/branches")
@UseGuards(SessionGuard, RolesGuard)
@Roles(Role.ADMIN)
export class AdminBranchesController {
  constructor(private readonly branchesService: InventoryBranchesService) {}

  @Get()
  async list(
    @Req() req: AuthenticatedRequest,
    @Query("includeInactive") includeInactive?: string,
  ) {
    const branches = await this.branchesService.listBranches(
      includeInactive !== "false",
    );
    const scopedBranchId = getScopedBranchId(req.user);
    const visible = scopedBranchId
      ? branches.filter((b) => String(b._id) === scopedBranchId)
      : branches;
    return { branches: visible, total: visible.length };
  }

  @Post("sync-alegra")
  @Throttle({
    default: { ttl: 60000, limit: 2 },
    short: { ttl: 1000, limit: 1 },
    medium: { ttl: 10000, limit: 2 },
    long: { ttl: 60000, limit: 2 },
  })
  @HttpCode(HttpStatus.OK)
  async syncFromAlegra(@Req() req: AuthenticatedRequest) {
    assertUnrestrictedBranchAdmin(req.user, "sincronizar bodegas de Alegra");
    return this.branchesService.syncWarehousesFromAlegra(req.user.userId);
  }

  @Get(":id")
  async getOne(
    @Req() req: AuthenticatedRequest,
    @Param("id", ParseObjectIdPipe) id: string,
  ) {
    const scopedBranchId = getScopedBranchId(req.user);
    if (scopedBranchId && id !== scopedBranchId) {
      throw new ForbiddenException(
        "Tu cuenta está restringida a su sucursal asignada.",
      );
    }
    return this.branchesService.getBranchById(id);
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  async create(@Req() req: AuthenticatedRequest, @Body() dto: CreateBranchDto) {
    assertUnrestrictedBranchAdmin(req.user, "crear nuevas sucursales");
    return this.branchesService.createBranch(dto, req.user.userId);
  }

  @Put(":id")
  async update(
    @Req() req: AuthenticatedRequest,
    @Param("id", ParseObjectIdPipe) id: string,
    @Body() dto: UpdateBranchDto,
  ) {
    await assertCanUpdateBranch(this.branchesService, req.user, id, dto);
    return this.branchesService.updateBranch(id, dto, req.user.userId);
  }

  @Patch(":id")
  async patchUpdate(
    @Req() req: AuthenticatedRequest,
    @Param("id", ParseObjectIdPipe) id: string,
    @Body() dto: UpdateBranchDto,
  ) {
    await assertCanUpdateBranch(this.branchesService, req.user, id, dto);
    return this.branchesService.updateBranch(id, dto, req.user.userId);
  }

  @Delete(":id")
  async deactivate(
    @Req() req: AuthenticatedRequest,
    @Param("id", ParseObjectIdPipe) id: string,
  ) {
    assertUnrestrictedBranchAdmin(req.user, "desactivar sucursales");
    return this.branchesService.deleteBranch(id, req.user.userId);
  }
}
