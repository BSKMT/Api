import {
  Injectable,
  Logger,
  NotFoundException,
  ConflictException,
  BadRequestException,
  Optional,
} from "@nestjs/common";
import { InjectModel } from "@nestjs/mongoose";
import { Model } from "mongoose";
import { KvCacheService } from "../../kv/kv-cache.service";
import { InventorySyncService } from "../../inventory/inventory-sync.service";
import {
  InventoryEntityType,
  InventoryReferenceType,
} from "../../inventory/schemas/inventory-movement.schema";
import {
  Course,
  CourseDocument,
  CourseStatus,
} from "../../events/schemas/course.schema";
import {
  CourseEnrollment,
  CourseEnrollmentDocument,
} from "../../events/schemas/course-enrollment.schema";
import { CreateCourseDto } from "../dto/create-course.dto";
import { UpdateCourseDto } from "../dto/update-course.dto";
import {
  ensureString,
  sanitizeQuery,
} from "../../common/utils/sanitize-query.util";
import { parsePositiveInt } from "../../common/utils/pagination.util";
import { sanitizeForLog } from "../../common/utils/log-redact.util";

@Injectable()
export class AdminCoursesService {
  private readonly logger = new Logger(AdminCoursesService.name);

  constructor(
    @InjectModel(Course.name)
    private readonly courseModel: Model<CourseDocument>,
    @InjectModel(CourseEnrollment.name)
    private readonly enrollmentModel: Model<CourseEnrollmentDocument>,
    private readonly kvCache: KvCacheService,
    @Optional() private readonly inventorySyncService?: InventorySyncService,
  ) {}

  private async invalidateCourseCache(slug?: string): Promise<void> {
    await this.kvCache.invalidatePrefix("courses:available:");
    if (slug) await this.kvCache.delete(`course:slug:${slug}`);
  }

  async listCourses(filters: {
    status?: string;
    level?: string;
    format?: string;
    limit?: number;
    page?: number;
  }) {
    const filter: Record<string, unknown> = {};
    const status = ensureString(filters.status);
    const level = ensureString(filters.level);
    const format = ensureString(filters.format);
    if (status) filter.status = status;
    if (level) filter.level = level;
    if (format) filter.format = format;

    const limit = parsePositiveInt(filters.limit, 50, 100);
    const page = parsePositiveInt(filters.page, 1, 10000);
    const skip = (page - 1) * limit;

    const [items, total] = await Promise.all([
      this.courseModel
        .find(filter)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      this.courseModel.countDocuments(filter),
    ]);

    return {
      items,
      total,
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    };
  }

  async getCourse(slug: string): Promise<CourseDocument> {
    const course = await this.courseModel.findOne({ slug }).lean();
    if (!course) {
      throw new NotFoundException("Curso no encontrado");
    }
    return course;
  }

  async createCourse(
    dto: CreateCourseDto,
    actorId = "",
  ): Promise<CourseDocument> {
    const existing = await this.courseModel.findOne({ slug: dto.slug });
    if (existing) {
      throw new ConflictException("Ya existe un curso con ese slug");
    }

    const sanitizedPayload: Record<string, unknown> = { ...dto };
    delete sanitizedPayload._id;
    if (dto.metadata) {
      sanitizedPayload.metadata = sanitizeQuery(dto.metadata);
    }
    const sanitizedItinerary = dto.itinerary
      ? dto.itinerary.map((item) => sanitizeQuery(item))
      : [];

    const created = await this.courseModel.create({
      ...sanitizedPayload,
      date: dto.date ? new Date(dto.date) : null,
      endDate: dto.endDate ? new Date(dto.endDate) : null,
      itinerary: sanitizedItinerary,
      status: dto.status ?? CourseStatus.DRAFT,
      enrolledCount: 0,
    });

    this.logger.log(
      `Course created: slug=${sanitizeForLog(dto.slug)} actor=${sanitizeForLog(actorId || "unknown")}`,
    );
    if (dto.alegraSyncEnabled !== false && this.inventorySyncService) {
      const cfg = await this.inventorySyncService
        .getSyncConfig()
        .catch(() => null);
      if (cfg?.syncEnabled && cfg.autoSyncCoursesToAlegra) {
        await this.inventorySyncService
          .syncCourseToAlegra(dto.slug)
          .catch(() => {});
      }
    }
    await this.invalidateCourseCache();
    return (
      (await this.courseModel.findOne({ slug: dto.slug }).lean()) ?? created
    );
  }

  private buildCourseUpdateFields(
    dto: UpdateCourseDto,
  ): Record<string, unknown> {
    const updateFields: Record<string, unknown> = { ...dto };
    delete updateFields._id;
    delete updateFields.slug;
    if (dto.metadata) {
      updateFields.metadata = sanitizeQuery(dto.metadata);
    }
    const assignNullableDate = (
      field: "date" | "endDate",
      value: string | null | undefined,
    ) => {
      if (value) {
        updateFields[field] = new Date(value);
      } else if (value === null || (value as unknown) === "") {
        updateFields[field] = null;
      } else {
        delete updateFields[field];
      }
    };
    assignNullableDate("date", dto.date);
    assignNullableDate("endDate", dto.endDate);

    if (dto.itinerary !== undefined) {
      updateFields.itinerary = dto.itinerary.map((item) => sanitizeQuery(item));
    }
    return updateFields;
  }

  async updateCourse(
    slug: string,
    dto: UpdateCourseDto,
    actorId = "",
  ): Promise<CourseDocument> {
    const existing = await this.courseModel.findOne({ slug }).lean();
    if (!existing) {
      throw new NotFoundException("Curso no encontrado");
    }
    const occupied =
      (existing.enrolledCount ?? 0) + (existing.posSoldCount ?? 0);
    if (
      dto.maxCapacity !== undefined &&
      dto.maxCapacity > 0 &&
      dto.maxCapacity < occupied
    ) {
      throw new BadRequestException(
        `No puedes reducir el cupo máximo por debajo de los inscritos actuales (${occupied}).`,
      );
    }

    const updateFields = this.buildCourseUpdateFields(dto);

    const updated = await this.courseModel.findOneAndUpdate(
      { slug },
      { $set: updateFields },
      { returnDocument: "after" },
    );
    if (!updated) {
      throw new NotFoundException("Curso no encontrado");
    }
    this.logger.log(
      `Course updated: slug=${sanitizeForLog(slug)} actor=${sanitizeForLog(actorId || "unknown")}`,
    );
    if (dto.alegraSyncEnabled !== false && this.inventorySyncService) {
      const cfg = await this.inventorySyncService
        .getSyncConfig()
        .catch(() => null);
      if (cfg?.syncEnabled && cfg.autoSyncCoursesToAlegra) {
        await this.inventorySyncService
          .syncCourseToAlegra(slug)
          .catch(() => {});
      }
    }
    await this.invalidateCourseCache(slug);
    return (await this.courseModel.findOne({ slug }).lean()) ?? updated;
  }

  async deleteCourse(slug: string, actorId = ""): Promise<{ message: string }> {
    const enrollmentsCount = await this.enrollmentModel.countDocuments({
      courseSlug: slug,
      status: { $ne: "CANCELLED" },
    });
    if (enrollmentsCount > 0) {
      throw new BadRequestException(
        `No se puede eliminar: existen ${enrollmentsCount} inscripciones activas. Usa archivar.`,
      );
    }

    const result = await this.courseModel.deleteOne({ slug });
    if (result.deletedCount === 0) {
      throw new NotFoundException("Curso no encontrado");
    }
    this.logger.log(
      `Course deleted: slug=${sanitizeForLog(slug)} actor=${sanitizeForLog(actorId || "unknown")}`,
    );
    await this.invalidateCourseCache(slug);
    return { message: "Curso eliminado exitosamente" };
  }

  async setStatus(
    slug: string,
    status: CourseStatus,
    actorId = "",
  ): Promise<CourseDocument> {
    const course = await this.courseModel.findOneAndUpdate(
      { slug },
      { $set: { status } },
      { returnDocument: "after" },
    );
    if (!course) {
      throw new NotFoundException("Curso no encontrado");
    }
    this.logger.log(
      `Course status set: slug=${sanitizeForLog(slug)} status=${status} actor=${sanitizeForLog(actorId || "unknown")}`,
    );
    if (this.inventorySyncService) {
      const cfg = await this.inventorySyncService
        .getSyncConfig()
        .catch(() => null);
      if (cfg?.syncEnabled && cfg.autoSyncCoursesToAlegra) {
        await this.inventorySyncService
          .syncCourseToAlegra(slug)
          .catch(() => {});
      }
    }
    await this.invalidateCourseCache(slug);
    return course;
  }

  async listEnrollments(courseSlug: string, filters: { status?: string }) {
    const course = await this.courseModel.findOne({ slug: courseSlug }).lean();
    if (!course) {
      throw new NotFoundException("Curso no encontrado");
    }

    const filter: Record<string, unknown> = { courseSlug };
    const status = ensureString(filters.status);
    if (status) filter.status = status;

    const items = await this.enrollmentModel
      .find(filter)
      .sort({ createdAt: -1 })
      .limit(500)
      .lean();

    return {
      course: {
        slug: course.slug,
        title: course.title,
        enrolledCount: course.enrolledCount,
        maxCapacity: course.maxCapacity,
      },
      enrollments: items,
    };
  }

  async adminCancelEnrollment(enrollmentId: string, actorId = "") {
    // M-05 / B-05: Atomic cancellation & alegraStockSynced reset prevents double-decrement & phantom Alegra restock.
    const prior = await this.enrollmentModel.findOneAndUpdate(
      { _id: enrollmentId, status: { $ne: "CANCELLED" } },
      { $set: { status: "CANCELLED", alegraStockSynced: false } },
      { returnDocument: "before" },
    );
    if (!prior) {
      const existing = await this.enrollmentModel.findById(enrollmentId).lean();
      if (!existing) {
        throw new NotFoundException("Inscripción no encontrada");
      }
      throw new BadRequestException("La inscripción ya está cancelada");
    }

    await this.courseModel.updateOne(
      { slug: prior.courseSlug, enrolledCount: { $gt: 0 } },
      { $inc: { enrolledCount: -1 } },
    );
    await this.invalidateCourseCache(prior.courseSlug);

    if (this.inventorySyncService && prior.alegraStockSynced) {
      const course = await this.courseModel
        .findOne({ slug: prior.courseSlug })
        .lean();
      if (course?.alegraItemId && course.alegraSyncEnabled !== false) {
        await this.inventorySyncService
          .adjustAlegraItemStockDelta({
            entityType: InventoryEntityType.COURSE,
            entitySlug: course.slug,
            entityName: course.title,
            alegraItemId: course.alegraItemId,
            alegraWarehouseId: course.alegraWarehouseId ?? null,
            type: "in",
            quantity: 1,
            referenceType: InventoryReferenceType.COURSE_ENROLLMENT,
            referenceId: enrollmentId,
            notes: `Cupo liberado por cancelación administrativa curso (${course.slug})`,
          })
          .catch(() => {});
      }
    }

    this.logger.log(
      `Enrollment admin-cancelled: id=${sanitizeForLog(enrollmentId)} actor=${sanitizeForLog(actorId || "unknown")}`,
    );
    const priorPlain = (typeof prior.toObject === "function"
      ? prior.toObject()
      : prior) as unknown as Record<string, unknown>;
    return {
      ...priorPlain,
      status: "CANCELLED",
      alegraStockSynced: false,
    } as unknown as CourseEnrollmentDocument;
  }
}
