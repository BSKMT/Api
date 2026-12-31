import { BadRequestException, ConflictException } from "@nestjs/common";
import { Model } from "mongoose";
import { EventDocument } from "../events/schemas/event.schema";
import { EventRegistrationDocument } from "../events/schemas/event-registration.schema";
import { CourseDocument } from "../events/schemas/course.schema";
import { CourseEnrollmentDocument } from "../events/schemas/course-enrollment.schema";
import {
  InventoryEntityType,
  InventoryReferenceType,
} from "./schemas/inventory-movement.schema";
import { InventorySyncConfigDocument } from "./schemas/inventory-sync-config.schema";
import { AlegraService } from "../alegra/alegra.service";
import { KvCacheService } from "../kv/kv-cache.service";
import { InventoryOperationsService } from "./inventory-operations.service";
import {
  computeRemainingCapacity,
  invalidateAllCourseCaches,
  invalidateAllEventCaches,
} from "./inventory-stock.helpers";
import { reconcileEventOrCourseFromAlegraItem } from "./inventory-sync-reconcile.helpers";

export async function countSyncedEventSeats(
  eventRegistrationModel: Model<EventRegistrationDocument> | undefined,
  eventSlug: string,
): Promise<number | undefined> {
  if (!eventRegistrationModel) return undefined;
  if (typeof eventRegistrationModel.aggregate === "function") {
    const agg = await eventRegistrationModel.aggregate<{ total: number }>([
      {
        $match: {
          eventSlug,
          status: { $ne: "CANCELLED" },
          alegraStockSynced: true,
        },
      },
      {
        $group: {
          _id: null,
          total: { $sum: { $max: [1, { $ifNull: ["$seatCount", 1] }] } },
        },
      },
    ]);
    return agg[0]?.total ?? 0;
  }
  const rows = await eventRegistrationModel
    .find({
      eventSlug,
      status: { $ne: "CANCELLED" },
      alegraStockSynced: true,
    })
    .select("seatCount")
    .limit(5000)
    .lean();
  return rows.reduce((sum, r) => sum + Math.max(1, r.seatCount ?? 1), 0);
}

export async function countSyncedCourseSeats(
  courseEnrollmentModel: Model<CourseEnrollmentDocument> | undefined,
  courseSlug: string,
): Promise<number | undefined> {
  if (!courseEnrollmentModel) return undefined;
  return courseEnrollmentModel.countDocuments({
    courseSlug,
    status: { $ne: "CANCELLED" },
    alegraStockSynced: true,
  });
}

export async function executeVerifyLiveEventCapacity(params: {
  eventModel: Model<EventDocument>;
  eventRegistrationModel?: Model<EventRegistrationDocument>;
  alegraService: AlegraService;
  operationsService: InventoryOperationsService;
  kvCache: KvCacheService;
  getSyncConfig: () => Promise<InventorySyncConfigDocument>;
  eventSlug: string;
  seatsRequested: number;
}): Promise<void> {
  const {
    eventModel,
    eventRegistrationModel,
    alegraService,
    operationsService,
    kvCache,
    getSyncConfig,
    eventSlug,
    seatsRequested,
  } = params;

  const [config, event] = await Promise.all([
    getSyncConfig(),
    eventModel.findOne({ slug: eventSlug }),
  ]);
  if (!event?.maxCapacity || event.maxCapacity <= 0) return;

  if (
    config.syncEnabled &&
    config.strictLiveCheckOnCheckout &&
    event.alegraSyncEnabled !== false &&
    event.alegraItemId &&
    alegraService.isAlegraEnabled()
  ) {
    const liveRes = await alegraService.getItemById(event.alegraItemId);
    if (liveRes.ok && liveRes.item) {
      const syncedOnlineOccupied = await countSyncedEventSeats(
        eventRegistrationModel,
        event.slug,
      );
      await reconcileEventOrCourseFromAlegraItem({
        entityType: InventoryEntityType.EVENT,
        doc: event,
        alegraItem: liveRes.item,
        recordMovement: (m) => operationsService.recordMovement(m),
        referenceType: InventoryReferenceType.EVENT_REGISTRATION,
        referenceId: `LIVE-EVT-${event.slug}`,
        syncedOnlineOccupied,
      });
      await invalidateAllEventCaches(kvCache, event.slug);
    } else if (config.strictFailClosedOnAlegraError) {
      throw new ConflictException(
        "No pudimos verificar los cupos disponibles en tiempo real con punto de venta. Intenta nuevamente en unos segundos.",
      );
    }
  }

  const remaining = computeRemainingCapacity(
    event.maxCapacity,
    event.registeredCount,
    event.posSoldCount,
  );
  if (remaining !== null && remaining < seatsRequested) {
    throw new BadRequestException(
      remaining === 0
        ? "El evento ha alcanzado su capacidad máxima (incluyendo ventas presenciales)."
        : `Solo quedan ${remaining} cupo(s) disponible(s) para este evento.`,
    );
  }
}

export async function executeVerifyLiveCourseCapacity(params: {
  courseModel: Model<CourseDocument>;
  courseEnrollmentModel?: Model<CourseEnrollmentDocument>;
  alegraService: AlegraService;
  operationsService: InventoryOperationsService;
  kvCache: KvCacheService;
  getSyncConfig: () => Promise<InventorySyncConfigDocument>;
  courseSlug: string;
}): Promise<void> {
  const {
    courseModel,
    courseEnrollmentModel,
    alegraService,
    operationsService,
    kvCache,
    getSyncConfig,
    courseSlug,
  } = params;

  const [config, course] = await Promise.all([
    getSyncConfig(),
    courseModel.findOne({ slug: courseSlug }),
  ]);
  if (!course?.maxCapacity || course.maxCapacity <= 0) return;

  if (
    config.syncEnabled &&
    config.strictLiveCheckOnCheckout &&
    course.alegraSyncEnabled !== false &&
    course.alegraItemId &&
    alegraService.isAlegraEnabled()
  ) {
    const liveRes = await alegraService.getItemById(course.alegraItemId);
    if (liveRes.ok && liveRes.item) {
      const syncedOnlineOccupied = await countSyncedCourseSeats(
        courseEnrollmentModel,
        course.slug,
      );
      await reconcileEventOrCourseFromAlegraItem({
        entityType: InventoryEntityType.COURSE,
        doc: course,
        alegraItem: liveRes.item,
        recordMovement: (m) => operationsService.recordMovement(m),
        referenceType: InventoryReferenceType.COURSE_ENROLLMENT,
        referenceId: `LIVE-CRS-${course.slug}`,
        syncedOnlineOccupied,
      });
      await invalidateAllCourseCaches(kvCache, course.slug);
    } else if (config.strictFailClosedOnAlegraError) {
      throw new ConflictException(
        "No pudimos verificar los cupos disponibles en tiempo real con punto de venta. Intenta nuevamente en unos segundos.",
      );
    }
  }

  const remaining = computeRemainingCapacity(
    course.maxCapacity,
    course.enrolledCount,
    course.posSoldCount,
  );
  if (remaining !== null && remaining < 1) {
    throw new BadRequestException(
      "El curso ha alcanzado su capacidad máxima (incluyendo ventas presenciales).",
    );
  }
}
