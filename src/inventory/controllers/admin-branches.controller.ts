import {
  Body,
  Controller,
  Delete,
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

interface AuthenticatedRequest extends Request {
  user: {
    userId: string;
    email?: string;
    name?: string | null;
    role?: string;
    adminPermissions?: string[];
    assignedBranchId?: string | null;
  };
}

@Controller("admin/branches")
@UseGuards(SessionGuard, RolesGuard)
@Roles(Role.ADMIN)
export class AdminBranchesController {
  constructor(private readonly branchesService: InventoryBranchesService) {}

  @Get()
  async list(@Query("includeInactive") includeInactive?: string) {
    const branches = await this.branchesService.listBranches(
      includeInactive !== "false",
    );
    return { branches, total: branches.length };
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
    return this.branchesService.syncWarehousesFromAlegra(req.user.userId);
  }

  @Get(":id")
  async getOne(@Param("id", ParseObjectIdPipe) id: string) {
    return this.branchesService.getBranchById(id);
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  async create(@Req() req: AuthenticatedRequest, @Body() dto: CreateBranchDto) {
    return this.branchesService.createBranch(dto, req.user.userId);
  }

  @Put(":id")
  async update(
    @Req() req: AuthenticatedRequest,
    @Param("id", ParseObjectIdPipe) id: string,
    @Body() dto: UpdateBranchDto,
  ) {
    return this.branchesService.updateBranch(id, dto, req.user.userId);
  }

  @Patch(":id")
  async patchUpdate(
    @Req() req: AuthenticatedRequest,
    @Param("id", ParseObjectIdPipe) id: string,
    @Body() dto: UpdateBranchDto,
  ) {
    return this.branchesService.updateBranch(id, dto, req.user.userId);
  }

  @Delete(":id")
  async deactivate(
    @Req() req: AuthenticatedRequest,
    @Param("id", ParseObjectIdPipe) id: string,
  ) {
    return this.branchesService.deleteBranch(id, req.user.userId);
  }
}
