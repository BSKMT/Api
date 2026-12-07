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
import type { Request } from "express";
import { SessionGuard } from "../../auth/session.guard";
import { RolesGuard } from "../../common/guards/roles.guard";
import { Role, Roles } from "../../common/decorators";
import { ParseObjectIdPipe } from "../../common/pipes/parse-object-id.pipe";
import { InventoryBranchesService } from "../inventory-branches.service";
import { CreateBranchDto, UpdateBranchDto } from "../dto/inventory.dto";

interface AuthenticatedRequest extends Request {
  user: { userId: string; email?: string; role?: string };
}

@Controller("admin/branches")
@UseGuards(SessionGuard, RolesGuard)
@Roles(Role.ADMIN, Role.EVENT_MANAGER)
export class AdminBranchesController {
  constructor(private readonly branchesService: InventoryBranchesService) {}

  @Get()
  async list(@Query("includeInactive") includeInactive?: string) {
    const branches = await this.branchesService.listBranches(
      includeInactive !== "false",
    );
    return { branches, total: branches.length };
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
  @Patch(":id")
  async update(
    @Req() req: AuthenticatedRequest,
    @Param("id", ParseObjectIdPipe) id: string,
    @Body() dto: UpdateBranchDto,
  ) {
    return this.branchesService.updateBranch(id, dto, req.user.userId);
  }

  @Delete(":id")
  async deactivate(@Param("id", ParseObjectIdPipe) id: string) {
    return this.branchesService.deleteBranch(id);
  }

  @Post("sync-alegra")
  @HttpCode(HttpStatus.OK)
  async syncFromAlegra() {
    return this.branchesService.syncWarehousesFromAlegra();
  }
}
