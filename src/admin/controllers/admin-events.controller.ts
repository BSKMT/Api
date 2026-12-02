import {
  Controller,
  Get,
  Post,
  Put,
  Patch,
  Delete,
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
import { AdminEventsService } from "../services/admin-events.service";
import { CreateEventDto } from "../dto/create-event.dto";
import { UpdateEventDto } from "../dto/update-event.dto";
import { EventStatus } from "../../events/schemas/event.schema";
import { ParseObjectIdPipe } from "../../common/pipes/parse-object-id.pipe";

interface AuthenticatedRequest extends Request {
  user: { userId: string; role?: string };
}

@Controller("admin/events")
@UseGuards(SessionGuard, RolesGuard)
@Roles(Role.ADMIN, Role.EVENT_MANAGER)
export class AdminEventsController {
  constructor(private readonly adminEventsService: AdminEventsService) {}

  @Get()
  async list(
    @Query("status") status?: string,
    @Query("category") category?: string,
    @Query("limit") limit?: string,
    @Query("page") page?: string,
  ) {
    return this.adminEventsService.listEvents({
      status,
      category,
      limit: limit ? Number.parseInt(limit, 10) : 50,
      page: page ? Number.parseInt(page, 10) : 1,
    });
  }

  @Get(":slug")
  async getOne(@Param("slug") slug: string) {
    return this.adminEventsService.getEvent(slug);
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  async create(@Req() req: AuthenticatedRequest, @Body() dto: CreateEventDto) {
    return this.adminEventsService.createEvent(dto, req.user.userId);
  }

  @Put(":slug")
  @Patch(":slug")
  async update(
    @Req() req: AuthenticatedRequest,
    @Param("slug") slug: string,
    @Body() dto: UpdateEventDto,
  ) {
    return this.adminEventsService.updateEvent(slug, dto, req.user.userId);
  }

  @Delete(":slug")
  async remove(@Req() req: AuthenticatedRequest, @Param("slug") slug: string) {
    return this.adminEventsService.deleteEvent(slug, req.user.userId);
  }

  @Post(":slug/publish")
  @HttpCode(HttpStatus.OK)
  async publish(@Req() req: AuthenticatedRequest, @Param("slug") slug: string) {
    return this.adminEventsService.setStatus(
      slug,
      EventStatus.PUBLISHED,
      req.user.userId,
    );
  }

  @Post(":slug/cancel")
  @HttpCode(HttpStatus.OK)
  async cancel(@Req() req: AuthenticatedRequest, @Param("slug") slug: string) {
    return this.adminEventsService.setStatus(
      slug,
      EventStatus.CANCELLED,
      req.user.userId,
    );
  }

  @Post(":slug/complete")
  @HttpCode(HttpStatus.OK)
  async complete(
    @Req() req: AuthenticatedRequest,
    @Param("slug") slug: string,
  ) {
    return this.adminEventsService.setStatus(
      slug,
      EventStatus.COMPLETED,
      req.user.userId,
    );
  }

  @Get(":slug/registrations")
  async listRegistrations(
    @Req() req: AuthenticatedRequest,
    @Param("slug") slug: string,
    @Query("status") status?: string,
    @Query("limit") limit?: string,
    @Query("page") page?: string,
  ) {
    return this.adminEventsService.listRegistrations(slug, {
      status,
      limit: limit ? Number.parseInt(limit, 10) : 50,
      page: page ? Number.parseInt(page, 10) : 1,
      // M-11: only ADMIN sees the full companion PII; EVENT_MANAGER
      // (inductor) gets a redacted view that omits `companionData.{documentId,phone,email}`.
      actorRole: req.user?.role ?? "",
    });
  }

  @Post("registrations/:id/confirm")
  @HttpCode(HttpStatus.OK)
  async confirmRegistration(
    @Req() req: AuthenticatedRequest,
    @Param("id", ParseObjectIdPipe) id: string,
  ) {
    return this.adminEventsService.adminConfirmRegistration(
      id,
      req.user.userId,
      req.user.role ?? "",
    );
  }

  @Post("registrations/:id/cancel")
  @HttpCode(HttpStatus.OK)
  async cancelRegistration(
    @Req() req: AuthenticatedRequest,
    @Param("id", ParseObjectIdPipe) id: string,
  ) {
    return this.adminEventsService.adminCancelRegistration(id, req.user.userId);
  }
}
