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
  NotFoundException,
  BadRequestException,
} from "@nestjs/common";
import { randomBytes } from "node:crypto";
import type { Request } from "express";
import { InjectModel } from "@nestjs/mongoose";
import { Model } from "mongoose";
import { SessionGuard } from "../../auth/session.guard";
import { GestionGuard } from "../../common/guards/gestion.guard";
import { RequireSubroles } from "../../common/decorators/subroles.decorator";
import {
  User,
  UserDocument,
  UserRole,
  UserSubrole,
} from "../../users/schemas/user.schema";
import { Course, CourseDocument } from "../../events/schemas/course.schema";
import {
  CourseEnrollment,
  CourseEnrollmentDocument,
} from "../../events/schemas/course-enrollment.schema";
import { ParseObjectIdPipe } from "../../common/pipes/parse-object-id.pipe";
import { ensureString } from "../../common/utils/sanitize-query.util";
import { IsString, IsNotEmpty, IsOptional, MaxLength } from "class-validator";

export class ScanCourseCheckInDto {
  @IsOptional()
  @IsString()
  @MaxLength(100)
  courseSlug?: string;

  @IsNotEmpty()
  @IsString()
  @MaxLength(500)
  codeOrQr!: string;
}
import {
  buildCheckInFilter,
  deriveGestionAttendee,
} from "../services/gestion-checkin.helpers";
import {
  fetchEnrichedCourseRoster,
  applyCourseCheckIn,
  authorizeCourseCoordinator,
  UpdateCourseProgressDto,
  type GestionActor,
} from "../services/gestion-cursos.helpers";

interface AuthenticatedGestionRequest extends Request {
  user: GestionActor;
}

@Controller("gestion/cursos")
@UseGuards(SessionGuard, GestionGuard)
@RequireSubroles(
  UserSubrole.LIDER_CURSOS,
  UserSubrole.GESTOR_CURSOS,
  UserSubrole.GESTOR_CAMPO,
  UserSubrole.GESTOR_OFICINA,
)
export class GestionCursosController {
  constructor(
    @InjectModel(Course.name)
    private readonly courseModel: Model<CourseDocument>,
    @InjectModel(CourseEnrollment.name)
    private readonly enrollmentModel: Model<CourseEnrollmentDocument>,
    @InjectModel(User.name)
    private readonly userModel: Model<UserDocument>,
  ) {}

  @Get("courses")
  async listCourses(@Req() req: AuthenticatedGestionRequest) {
    const isSuper =
      req.user.role === (UserRole.ADMIN as string) ||
      req.user.role === (UserRole.SUPERADMIN as string) ||
      (req.user.subrol as string | null) ===
        (UserSubrole.LIDER_CURSOS as string);
    const filter: Record<string, unknown> = isSuper
      ? {}
      : { coordinatorId: req.user.userId };

    const courses = await this.courseModel
      .find(filter)
      .select(
        "_id slug title level format duration durationHours date endDate enrolledCount maxCapacity coordinatorId coordinatorName coordinatorEmail status",
      )
      .sort({ createdAt: -1 })
      .limit(100)
      .lean();
    return { courses };
  }

  @Get("roster")
  async listRoster(
    @Req() req: AuthenticatedGestionRequest,
    @Query("courseSlug") courseSlug?: unknown,
  ) {
    return fetchEnrichedCourseRoster(
      ensureString(courseSlug),
      this.enrollmentModel,
      this.userModel,
      this.courseModel,
      req.user,
    );
  }

  @Post("scan-checkin")
  @HttpCode(HttpStatus.OK)
  async scanCheckIn(
    @Req() req: AuthenticatedGestionRequest,
    @Body() dto: ScanCourseCheckInDto,
  ) {
    const filter = buildCheckInFilter(dto.codeOrQr, "COURSE");
    const enrollment = await this.enrollmentModel.findOne(filter);
    if (!enrollment) {
      throw new NotFoundException(
        "No se encontró ninguna matrícula a curso con este código o QR.",
      );
    }

    const course = await this.courseModel.findOne({
      slug: enrollment.courseSlug,
    });
    if (!course) {
      throw new NotFoundException(
        "El curso asociado a esta matrícula no fue encontrado.",
      );
    }

    // AUD-M06: Authorize coordinator BEFORE revealing course title/slug mismatch.
    authorizeCourseCoordinator(course, req.user);

    if (dto.courseSlug && course.slug !== dto.courseSlug) {
      throw new BadRequestException(
        `Este ticket pertenece al curso "${course.title}", no al curso seleccionado.`,
      );
    }

    if (enrollment.status === "CANCELLED") {
      throw new BadRequestException(
        "No se puede confirmar asistencia de una matrícula cancelada.",
      );
    }

    if (
      course.nonMemberPrice &&
      course.nonMemberPrice > 0 &&
      !enrollment.paymentConfirmed
    ) {
      throw new BadRequestException(
        "El pago de la matrícula de este estudiante se encuentra pendiente.",
      );
    }

    const u = await this.userModel
      .findById(enrollment.userId)
      .select("email profile contractorInfo")
      .lean();
    const attendee = deriveGestionAttendee(
      u as unknown as Record<string, unknown>,
      "Estudiante",
    );

    const attendeeSummary = (
      target: CourseEnrollmentDocument,
      checkedInByName?: string | null,
    ) => ({
      name: attendee.name,
      email: attendee.email,
      phone: attendee.phone,
      checkInCode: target.checkInCode,
      attendedAt: target.attendedAt,
      checkedInByName,
    });

    if (enrollment.attendanceConfirmed) {
      return {
        success: false,
        alreadyCheckedIn: true,
        message: `Asistencia ya confirmada previamente (${
          enrollment.attendedAt
            ? new Date(enrollment.attendedAt).toLocaleTimeString("es-CO", {
                hour: "2-digit",
                minute: "2-digit",
              })
            : "en campo"
        }).`,
        attendee: attendeeSummary(enrollment, enrollment.checkedInByName),
        enrollment,
      };
    }

    const { updated, checkedByName } = await applyCourseCheckIn(
      this.enrollmentModel,
      enrollment,
      req.user,
    );
    if (!updated) {
      const latest = await this.enrollmentModel.findById(enrollment._id);
      if (latest?.status === "CANCELLED") {
        throw new BadRequestException(
          "No se puede confirmar asistencia de una matrícula cancelada.",
        );
      }
      const ref = latest ?? enrollment;
      return {
        success: false,
        alreadyCheckedIn: true,
        message: `Asistencia ya confirmada previamente (${
          ref.attendedAt
            ? new Date(ref.attendedAt).toLocaleTimeString("es-CO", {
                hour: "2-digit",
                minute: "2-digit",
              })
            : "en campo"
        }).`,
        attendee: attendeeSummary(ref, ref.checkedInByName),
        enrollment: ref,
      };
    }

    return {
      success: true,
      alreadyCheckedIn: false,
      message: `¡Asistencia confirmada para ${attendee.name}!`,
      attendee: attendeeSummary(updated, checkedByName),
      enrollment: updated,
    };
  }

  @Post("check-in/:id")
  @Put("check-in/:id")
  @Patch("check-in/:id")
  @HttpCode(HttpStatus.OK)
  async checkIn(
    @Param("id", ParseObjectIdPipe) id: string,
    @Req() req: AuthenticatedGestionRequest,
  ) {
    const enrollment = await this.enrollmentModel.findById(id);
    if (!enrollment)
      throw new NotFoundException("Matrícula a curso no encontrada");
    const course = await this.courseModel.findOne({
      slug: enrollment.courseSlug,
    });
    if (!course) throw new NotFoundException("Curso asociado no encontrado");

    authorizeCourseCoordinator(course, req.user);

    // M-03: Enforce same cancellation and payment checks as scan-checkin.
    if (enrollment.status === "CANCELLED") {
      throw new BadRequestException(
        "No se puede confirmar asistencia de una matrícula cancelada.",
      );
    }
    if (
      course.nonMemberPrice &&
      course.nonMemberPrice > 0 &&
      !enrollment.paymentConfirmed
    ) {
      throw new BadRequestException(
        "El pago de la matrícula de este estudiante se encuentra pendiente.",
      );
    }

    const { updated } = await applyCourseCheckIn(
      this.enrollmentModel,
      enrollment,
      req.user,
    );
    if (!updated) {
      const latest = await this.enrollmentModel.findById(enrollment._id);
      if (latest?.status === "CANCELLED") {
        throw new BadRequestException(
          "No se puede confirmar asistencia de una matrícula cancelada.",
        );
      }
      return {
        success: false,
        alreadyCheckedIn: true,
        message: "La asistencia de este alumno ya fue confirmada previamente.",
        enrollment: latest ?? enrollment,
      };
    }

    return {
      success: true,
      message: "Asistencia de alumno confirmada en campo.",
      enrollment: updated,
    };
  }

  @Post("progress/:id")
  @Put("progress/:id")
  @Patch("progress/:id")
  @HttpCode(HttpStatus.OK)
  async updateProgress(
    @Param("id", ParseObjectIdPipe) id: string,
    @Body() dto: UpdateCourseProgressDto,
    @Req() req: AuthenticatedGestionRequest,
  ) {
    const enrollment = await this.enrollmentModel.findById(id);
    if (!enrollment)
      throw new NotFoundException("Inscripción a curso no encontrada");
    const course = await this.courseModel.findOne({
      slug: enrollment.courseSlug,
    });
    if (!course) throw new NotFoundException("Curso asociado no encontrado");

    authorizeCourseCoordinator(course, req.user);

    // AUD-M05: Never update progress or mark COMPLETED on a CANCELLED enrollment.
    if (enrollment.status === "CANCELLED") {
      throw new BadRequestException(
        "No se puede actualizar el progreso de una matrícula cancelada.",
      );
    }

    if (!enrollment.paymentConfirmed) {
      throw new BadRequestException(
        "El pago de la matrícula de este estudiante no ha sido confirmado.",
      );
    }

    enrollment.progress = Math.min(Math.max(dto.progress, 0), 100);
    if (dto.status) enrollment.status = dto.status;
    if (enrollment.progress >= 100) {
      enrollment.status = "COMPLETED";
      enrollment.completedAt ??= new Date();
      if (!enrollment.certificateId) {
        const ts = Date.now().toString(36).toUpperCase();
        const suffix = randomBytes(4).toString("hex").toUpperCase();
        enrollment.certificateId = `CERT-BSK-${ts}-${suffix}`;
      }
    }

    await enrollment.save();
    return {
      success: true,
      message: "Progreso del alumno actualizado",
      enrollment,
    };
  }
}
