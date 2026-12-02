import {
  Controller,
  Get,
  Post,
  Put,
  Patch,
  Body,
  Param,
  Query,
  Req,
  UseGuards,
  HttpCode,
  HttpStatus,
} from "@nestjs/common";
import type { Request } from "express";
import { SessionGuard } from "../../auth/session.guard";
import { RolesGuard } from "../../common/guards/roles.guard";
import { Roles, Role } from "../../common/decorators";
import { AdminArphaService } from "../services/admin-arpha.service";
import { AssignArphaRequestDto } from "../dto/assign-arpha-request.dto";
import { UpdateArphaStatusDto } from "../dto/update-arpha-status.dto";
import { ParseObjectIdPipe } from "../../common/pipes/parse-object-id.pipe";

interface AuthenticatedRequest extends Request {
  user: { userId: string; role?: string };
}

@Controller("admin/arpha")
@UseGuards(SessionGuard, RolesGuard)
@Roles(Role.ADMIN, Role.MODERATOR, Role.ROAD_CAPTAIN)
export class AdminArphaController {
  constructor(private readonly adminArphaService: AdminArphaService) {}

  @Get("requests")
  async list(
    @Query("status") status?: string,
    @Query("requestType") requestType?: string,
    @Query("limit") limit?: string,
    @Query("page") page?: string,
  ) {
    return this.adminArphaService.listRequests({
      status,
      requestType,
      limit: limit ? Number.parseInt(limit, 10) : 50,
      page: page ? Number.parseInt(page, 10) : 1,
    });
  }

  @Get("requests/:id")
  async getOne(@Param("id", ParseObjectIdPipe) id: string) {
    return this.adminArphaService.getRequest(id);
  }

  @Post("requests/:id/assign")
  @HttpCode(HttpStatus.OK)
  async assign(
    @Req() req: AuthenticatedRequest,
    @Param("id", ParseObjectIdPipe) id: string,
    @Body() dto: AssignArphaRequestDto,
  ) {
    return this.adminArphaService.assignRequest(id, dto, req.user.userId);
  }

  @Post("requests/:id/status")
  @Put("requests/:id/status")
  @Patch("requests/:id/status")
  @HttpCode(HttpStatus.OK)
  async updateStatus(
    @Req() req: AuthenticatedRequest,
    @Param("id", ParseObjectIdPipe) id: string,
    @Body() dto: UpdateArphaStatusDto,
  ) {
    return this.adminArphaService.updateStatus(id, dto, req.user.userId);
  }
}
