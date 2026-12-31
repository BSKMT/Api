import { Model } from "mongoose";
import { InventorySyncService } from "../../inventory/inventory-sync.service";
import {
  InventoryEntityType,
  InventoryReferenceType,
} from "../../inventory/schemas/inventory-movement.schema";
import {
  CourseDocument,
  CourseStatus,
} from "../../events/schemas/course.schema";
import { CreateCourseDto } from "../dto/create-course.dto";
import { UpdateCourseDto } from "../dto/update-course.dto";
import { sanitizeQuery } from "../../common/utils/sanitize-query.util";

export function buildCourseCreatePayload(
  dto: CreateCourseDto,
): Record<string, unknown> {
  const sanitizedPayload: Record<string, unknown> = { ...dto };
  delete sanitizedPayload._id;
  if (dto.metadata) {
    sanitizedPayload.metadata = sanitizeQuery(dto.metadata);
  }
  const sanitizedItinerary = dto.itinerary
    ? dto.itinerary.map((item) => sanitizeQuery(item))
    : [];

  return {
    ...sanitizedPayload,
    date: dto.date ? new Date(dto.date) : null,
    endDate: dto.endDate ? new Date(dto.endDate) : null,
    itinerary: sanitizedItinerary,
    status: dto.status ?? CourseStatus.DRAFT,
    enrolledCount: 0,
  };
}

export function buildCourseUpdateFields(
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

export async function maybeSyncCourseToAlegra(
  slug: string,
  alegraSyncEnabled: boolean | undefined,
  inventorySyncService?: InventorySyncService,
): Promise<void> {
  if (alegraSyncEnabled === false || !inventorySyncService) {
    return;
  }
  const cfg = await inventorySyncService.getSyncConfig().catch(() => null);
  if (cfg?.syncEnabled && cfg.autoSyncCoursesToAlegra) {
    await inventorySyncService.syncCourseToAlegra(slug).catch(() => {});
  }
}

export async function restockCancelledCourseInAlegra(
  courseModel: Model<CourseDocument>,
  inventorySyncService: InventorySyncService | undefined,
  params: {
    courseSlug: string;
    enrollmentId: string;
    alegraStockSynced?: boolean;
  },
): Promise<void> {
  if (!inventorySyncService || !params.alegraStockSynced) {
    return;
  }
  const course = await courseModel.findOne({ slug: params.courseSlug }).lean();
  if (course?.alegraItemId && course.alegraSyncEnabled !== false) {
    await inventorySyncService
      .adjustAlegraItemStockDelta({
        entityType: InventoryEntityType.COURSE,
        entitySlug: course.slug,
        entityName: course.title,
        alegraItemId: course.alegraItemId,
        alegraWarehouseId: course.alegraWarehouseId ?? null,
        type: "in",
        quantity: 1,
        referenceType: InventoryReferenceType.COURSE_ENROLLMENT,
        referenceId: params.enrollmentId,
        notes: `Cupo liberado por cancelación administrativa curso (${course.slug})`,
      })
      .catch(() => {});
  }
}
