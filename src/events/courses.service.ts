import { Injectable, Logger, Optional } from "@nestjs/common";
import { InjectModel } from "@nestjs/mongoose";
import { Model } from "mongoose";
import { KvCacheService } from "../kv/kv-cache.service";
import { Course, CourseDocument } from "./schemas/course.schema";
import {
  CourseEnrollment,
  CourseEnrollmentDocument,
} from "./schemas/course-enrollment.schema";
import { NotificationsService } from "../notifications/notifications.service";
import {
  calculateCoursePricing,
  executeEnrollInCourse,
  executeLinkCoursePayment,
} from "./events-course.helpers";
import {
  executeCourseProgress,
  executeCancelCourseEnrollment,
} from "./events-course-progress.helpers";
import {
  queryAvailableCourses,
  queryCourseBySlug,
} from "./events-query.helpers";
import {
  generateCheckInCode,
  buildQrTicketPayload,
  isSignedQrPayload,
} from "./events-checkin.helpers";
import { ConfigService } from "@nestjs/config";
import { User, UserDocument } from "../users/schemas/user.schema";
import { BirdEmailService } from "../bird/bird-email.service";
import { dispatchConfirmedCourseTicketNotification } from "./events-ticket-notification.helper";
import type { CoursePricing } from "./events.constants";
import type { CoursePricingInput } from "./events-course-pricing.helpers";
import { InventorySyncService } from "../inventory/inventory-sync.service";
import {
  InventoryEntityType,
  InventoryReferenceType,
} from "../inventory/schemas/inventory-movement.schema";
import { invalidateAllCourseCaches } from "../inventory/inventory-stock.helpers";

@Injectable()
export class CoursesService {
  private readonly logger = new Logger(CoursesService.name);

  constructor(
    @InjectModel(Course.name)
    private readonly courseModel: Model<CourseDocument>,
    @InjectModel(CourseEnrollment.name)
    private readonly courseEnrollmentModel: Model<CourseEnrollmentDocument>,
    @InjectModel(User.name)
    private readonly userModel: Model<UserDocument>,
    private readonly notificationsService: NotificationsService,
    private readonly kvCache: KvCacheService,
    private readonly birdEmailService: BirdEmailService,
    private readonly configService: ConfigService,
    @Optional() private readonly inventorySyncService?: InventorySyncService,
  ) {}

  async getAvailableCourses(limit = 6) {
    return queryAvailableCourses(this.courseModel, this.kvCache, limit);
  }

  async getCourseBySlug(slug: string) {
    return queryCourseBySlug(this.courseModel, this.kvCache, slug);
  }

  async getInternalCourseForInvoicing(slug: string) {
    return this.courseModel
      .findOne({ slug })
      .select("slug title alegraItemId alegraWarehouseId")
      .lean();
  }

  async enrollInCourse(
    userId: string,
    courseSlug: string,
    membershipLevel: string | null,
  ): Promise<{ enrollment: CourseEnrollmentDocument; pricing: CoursePricing }> {
    if (this.inventorySyncService) {
      await this.inventorySyncService.verifyLiveCourseCapacity(courseSlug);
    }

    const result = await executeEnrollInCourse(
      this.courseModel,
      this.courseEnrollmentModel,
      userId,
      courseSlug,
      membershipLevel,
      this.logger,
    );

    await invalidateAllCourseCaches(this.kvCache, courseSlug);

    if (
      result.enrollment.status === "ACTIVE" &&
      result.enrollment.paymentConfirmed
    ) {
      const course = await this.courseModel.findOne({ slug: courseSlug });
      if (course) {
        if (
          !result.pricing.requiresPayment &&
          !result.enrollment.alegraStockSynced &&
          this.inventorySyncService &&
          course.alegraItemId &&
          course.alegraSyncEnabled !== false
        ) {
          const adjId = await this.inventorySyncService
            .adjustAlegraItemStockDelta({
              entityType: InventoryEntityType.COURSE,
              entitySlug: course.slug,
              entityName: course.title,
              alegraItemId: course.alegraItemId,
              alegraWarehouseId: course.alegraWarehouseId ?? null,
              type: "out",
              quantity: 1,
              referenceType: InventoryReferenceType.COURSE_ENROLLMENT,
              referenceId: String(result.enrollment._id),
              notes: `Inscripción gratuita confirmada curso ${course.slug}`,
            })
            .catch(() => null);
          if (adjId) {
            await this.courseEnrollmentModel.updateOne(
              { _id: result.enrollment._id },
              { $set: { alegraStockSynced: true, alegraAdjustmentId: adjId } },
            );
          }
        }

        const panelUrl =
          this.configService.get<string>("PANEL_URL") ??
          "https://panel.bskmt.com";
        void dispatchConfirmedCourseTicketNotification(
          result.enrollment,
          course,
          this.courseEnrollmentModel,
          this.userModel,
          this.birdEmailService,
          panelUrl,
          this.logger,
        );
      }
    }

    return result;
  }

  async markCourseEnrollmentAlegraSynced(
    userId: string,
    courseSlug: string,
  ): Promise<void> {
    await this.courseEnrollmentModel.updateOne(
      { userId, courseSlug },
      { $set: { alegraStockSynced: true } },
    );
  }

  calculateCoursePricing(
    course: CoursePricingInput,
    membershipLevel: string | null,
  ): CoursePricing {
    return calculateCoursePricing(course, membershipLevel);
  }

  async cancelCourseEnrollment(userId: string, courseSlug: string) {
    const res = await executeCancelCourseEnrollment(
      this.courseModel,
      this.courseEnrollmentModel,
      this.notificationsService,
      userId,
      courseSlug,
      this.logger,
    );
    await invalidateAllCourseCaches(this.kvCache, courseSlug);

    if (this.inventorySyncService && res.hadAlegraStockSynced) {
      const course = await this.courseModel
        .findOne({ slug: courseSlug })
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
            referenceId: `${courseSlug}:${userId}`,
            notes: `Cupo liberado por cancelación de inscripción curso (${course.slug})`,
          })
          .catch(() => {});
      }
    }
    return { message: res.message };
  }

  async updateCourseProgress(
    userId: string,
    courseSlug: string,
    progress: number,
  ) {
    return executeCourseProgress(
      this.courseModel,
      this.courseEnrollmentModel,
      userId,
      courseSlug,
      progress,
    );
  }

  async linkCoursePayment(
    userId: string,
    courseSlug: string,
    transactionReference: string,
  ): Promise<CourseEnrollmentDocument> {
    const enrollment = await executeLinkCoursePayment(
      this.courseEnrollmentModel,
      userId,
      courseSlug,
      transactionReference,
      this.logger,
    );

    if (enrollment.paymentConfirmed) {
      const course = await this.courseModel.findOne({ slug: courseSlug });
      if (course) {
        const panelUrl =
          this.configService.get<string>("PANEL_URL") ??
          "https://panel.bskmt.com";
        void dispatchConfirmedCourseTicketNotification(
          enrollment,
          course,
          this.courseEnrollmentModel,
          this.userModel,
          this.birdEmailService,
          panelUrl,
          this.logger,
        );
      }
    }

    return enrollment;
  }

  async getMyEnrollments(userId: string, includeCancelled = false) {
    const filter: Record<string, unknown> = { userId };
    if (!includeCancelled) {
      filter.status = { $ne: "CANCELLED" };
    }
    const enrollments = await this.courseEnrollmentModel
      .find(filter)
      .sort({ createdAt: -1 })
      .limit(200);
    const pendingSaves: Promise<unknown>[] = [];
    for (const enr of enrollments) {
      if (!enr.checkInCode || !isSignedQrPayload(enr.qrCodeData)) {
        const code = enr.checkInCode || generateCheckInCode("CRS");
        enr.checkInCode = code;
        enr.qrCodeData = buildQrTicketPayload("COURSE", {
          registrationId: String(enr._id),
          slug: enr.courseSlug,
          checkInCode: code,
          userId,
        });
        pendingSaves.push(enr.save());
      }
    }
    if (pendingSaves.length > 0) {
      await Promise.all(pendingSaves);
    }
    return enrollments;
  }

  async getEnrollmentByUserAndCourse(userId: string, courseSlug: string) {
    const enrollment = await this.courseEnrollmentModel.findOne({
      userId,
      courseSlug,
    });
    if (
      enrollment &&
      (!enrollment.checkInCode || !isSignedQrPayload(enrollment.qrCodeData))
    ) {
      const code = enrollment.checkInCode || generateCheckInCode("CRS");
      enrollment.checkInCode = code;
      enrollment.qrCodeData = buildQrTicketPayload("COURSE", {
        registrationId: String(enrollment._id),
        slug: courseSlug,
        checkInCode: code,
        userId,
      });
      await enrollment.save();
    }
    return enrollment;
  }
}
