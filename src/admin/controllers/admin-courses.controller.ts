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
import { AdminCoursesService } from "../services/admin-courses.service";
import { CreateCourseDto } from "../dto/create-course.dto";
import { UpdateCourseDto } from "../dto/update-course.dto";
import { CourseStatus } from "../../events/schemas/course.schema";
import { ParseObjectIdPipe } from "../../common/pipes/parse-object-id.pipe";

interface AuthenticatedRequest extends Request {
  user: { userId: string; role?: string };
}

@Controller("admin/courses")
@UseGuards(SessionGuard, RolesGuard)
@Roles(Role.ADMIN, Role.EVENT_MANAGER)
export class AdminCoursesController {
  constructor(private readonly adminCoursesService: AdminCoursesService) {}

  @Get()
  async list(
    @Query("status") status?: string,
    @Query("level") level?: string,
    @Query("format") format?: string,
    @Query("limit") limit?: string,
    @Query("page") page?: string,
  ) {
    return this.adminCoursesService.listCourses({
      status,
      level,
      format,
      limit: limit ? Number.parseInt(limit, 10) : 50,
      page: page ? Number.parseInt(page, 10) : 1,
    });
  }

  @Get(":slug")
  async getOne(@Param("slug") slug: string) {
    return this.adminCoursesService.getCourse(slug);
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  async create(@Req() req: AuthenticatedRequest, @Body() dto: CreateCourseDto) {
    return this.adminCoursesService.createCourse(dto, req.user.userId);
  }

  @Put(":slug")
  @Patch(":slug")
  async update(
    @Req() req: AuthenticatedRequest,
    @Param("slug") slug: string,
    @Body() dto: UpdateCourseDto,
  ) {
    return this.adminCoursesService.updateCourse(slug, dto, req.user.userId);
  }

  @Delete(":slug")
  async remove(@Req() req: AuthenticatedRequest, @Param("slug") slug: string) {
    return this.adminCoursesService.deleteCourse(slug, req.user.userId);
  }

  @Post(":slug/publish")
  @HttpCode(HttpStatus.OK)
  async publish(@Req() req: AuthenticatedRequest, @Param("slug") slug: string) {
    return this.adminCoursesService.setStatus(
      slug,
      CourseStatus.PUBLISHED,
      req.user.userId,
    );
  }

  @Post(":slug/archive")
  @HttpCode(HttpStatus.OK)
  async archive(@Req() req: AuthenticatedRequest, @Param("slug") slug: string) {
    return this.adminCoursesService.setStatus(
      slug,
      CourseStatus.ARCHIVED,
      req.user.userId,
    );
  }

  @Get(":slug/enrollments")
  async listEnrollments(
    @Param("slug") slug: string,
    @Query("status") status?: string,
  ) {
    return this.adminCoursesService.listEnrollments(slug, { status });
  }

  @Post("enrollments/:id/cancel")
  @HttpCode(HttpStatus.OK)
  async cancelEnrollment(
    @Req() req: AuthenticatedRequest,
    @Param("id", ParseObjectIdPipe) id: string,
  ) {
    return this.adminCoursesService.adminCancelEnrollment(id, req.user.userId);
  }
}
