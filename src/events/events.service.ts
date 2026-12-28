import { Injectable, Logger, Optional } from "@nestjs/common";
import { InjectModel } from "@nestjs/mongoose";
import { Model } from "mongoose";
import { KvCacheService } from "../kv/kv-cache.service";
import {
  EventRegistration,
  EventRegistrationDocument,
} from "./schemas/event-registration.schema";
import { Event, EventDocument } from "./schemas/event.schema";
import { Course, CourseDocument } from "./schemas/course.schema";
import {
  CourseEnrollment,
  CourseEnrollmentDocument,
} from "./schemas/course-enrollment.schema";
import { RegisterEventDto } from "./dto/register-event.dto";
import { SubmitCompanionDto } from "./dto/submit-companion.dto";
import { NotificationsService } from "../notifications/notifications.service";
import { CoursesService } from "./courses.service";
import {
  executeRegisterForEvent,
  executeConfirmRegistration,
  executeAcceptWaiver,
  executeSubmitCompanionData,
  executeLinkPayment,
} from "./events-registration-actions.helpers";
import {
  queryUpcomingEvents,
  queryFeaturedEvents,
  queryEventBySlug,
  queryEventStats,
} from "./events-query.helpers";
import {
  executeCancelRegistration,
  executeSweepStaleRegistrations,
} from "./events-sweep.helpers";
import { ConfigService } from "@nestjs/config";
import { User, UserDocument } from "../users/schemas/user.schema";
import { BirdEmailService } from "../bird/bird-email.service";
import {
  dispatchEventTicketIfEligible,
  ensureRegistrationCheckInCode,
} from "./events-ticket-dispatch.helper";
import type { CoursePricing } from "./events.constants";
import type { CoursePricingInput } from "./events-course-pricing.helpers";
import { InventorySyncService } from "../inventory/inventory-sync.service";
import {
  InventoryEntityType,
  InventoryReferenceType,
} from "../inventory/schemas/inventory-movement.schema";
import { invalidateAllEventCaches } from "../inventory/inventory-stock.helpers";

export { MEMBER_LEVELS } from "./events.constants";
export type { CoursePricing, CoursePricingInput };

@Injectable()
export class EventsService {
  private readonly logger = new Logger(EventsService.name);

  constructor(
    @InjectModel(EventRegistration.name)
    private readonly eventRegistrationModel: Model<EventRegistrationDocument>,
    @InjectModel(Event.name)
    private readonly eventModel: Model<EventDocument>,
    @InjectModel(Course.name)
    private readonly courseModel: Model<CourseDocument>,
    @InjectModel(CourseEnrollment.name)
    private readonly courseEnrollmentModel: Model<CourseEnrollmentDocument>,
    @InjectModel(User.name)
    private readonly userModel: Model<UserDocument>,
    private readonly notificationsService: NotificationsService,
    private readonly kvCache: KvCacheService,
    private readonly coursesService: CoursesService,
    private readonly birdEmailService: BirdEmailService,
    private readonly configService: ConfigService,
    @Optional() private readonly inventorySyncService?: InventorySyncService,
  ) {}

  async registerForEvent(
    userId: string,
    dto: RegisterEventDto,
    membershipLevel: string | null,
  ): Promise<EventRegistrationDocument> {
    const seatsRequested = dto.attendanceMode === "with-companion" ? 2 : 1;
    if (this.inventorySyncService) {
      await this.inventorySyncService.verifyLiveEventCapacity(
        dto.eventSlug,
        seatsRequested,
      );
    }

    const registration = await executeRegisterForEvent(
      this.eventModel,
      this.eventRegistrationModel,
      userId,
      dto,
      membershipLevel,
      this.logger,
    );

    await invalidateAllEventCaches(this.kvCache, dto.eventSlug);

    // If registration is immediately CONFIRMED (free member solo), adjust Alegra POS stock
    if (
      registration.status === "CONFIRMED" &&
      !registration.alegraStockSynced &&
      this.inventorySyncService
    ) {
      const event = await this.eventModel
        .findOne({ slug: dto.eventSlug })
        .lean();
      if (event?.alegraItemId && event.alegraSyncEnabled !== false) {
        const adjId = await this.inventorySyncService
          .adjustAlegraItemStockDelta({
            entityType: InventoryEntityType.EVENT,
            entitySlug: event.slug,
            entityName: event.title,
            alegraItemId: event.alegraItemId,
            alegraWarehouseId: event.alegraWarehouseId ?? null,
            type: "out",
            quantity: registration.seatCount ?? seatsRequested,
            referenceType: InventoryReferenceType.EVENT_REGISTRATION,
            referenceId: String(registration._id),
            notes: `Inscripción gratuita confirmada evento ${event.slug}`,
          })
          .catch(() => null);
        if (adjId) {
          await this.eventRegistrationModel.updateOne(
            { _id: registration._id },
            { $set: { alegraStockSynced: true, alegraAdjustmentId: adjId } },
          );
        }
      }
    }

    dispatchEventTicketIfEligible(registration, dto.eventSlug, {
      eventModel: this.eventModel,
      eventRegistrationModel: this.eventRegistrationModel,
      userModel: this.userModel,
      birdEmailService: this.birdEmailService,
      configService: this.configService,
      logger: this.logger,
    });

    return registration;
  }

  async confirmRegistration(
    userId: string,
    eventSlug: string,
  ): Promise<EventRegistrationDocument> {
    const registration = await executeConfirmRegistration(
      this.eventModel,
      this.eventRegistrationModel,
      userId,
      eventSlug,
      this.logger,
    );

    // Free active-member registrations confirmed here must also decrement Alegra stock
    if (
      registration.status === "CONFIRMED" &&
      !registration.paymentConfirmed &&
      registration.membershipStatus === "active-member" &&
      !registration.alegraStockSynced &&
      this.inventorySyncService
    ) {
      const event = await this.eventModel.findOne({ slug: eventSlug }).lean();
      if (event?.alegraItemId && event.alegraSyncEnabled !== false) {
        const adjId = await this.inventorySyncService
          .adjustAlegraItemStockDelta({
            entityType: InventoryEntityType.EVENT,
            entitySlug: event.slug,
            entityName: event.title,
            alegraItemId: event.alegraItemId,
            alegraWarehouseId: event.alegraWarehouseId ?? null,
            type: "out",
            quantity: registration.seatCount ?? 1,
            referenceType: InventoryReferenceType.EVENT_REGISTRATION,
            referenceId: String(registration._id),
            notes: `Confirmación gratuita evento ${event.slug}`,
          })
          .catch(() => null);
        if (adjId) {
          await this.eventRegistrationModel.updateOne(
            { _id: registration._id },
            { $set: { alegraStockSynced: true, alegraAdjustmentId: adjId } },
          );
        }
      }
    }

    dispatchEventTicketIfEligible(registration, eventSlug, {
      eventModel: this.eventModel,
      eventRegistrationModel: this.eventRegistrationModel,
      userModel: this.userModel,
      birdEmailService: this.birdEmailService,
      configService: this.configService,
      logger: this.logger,
    });

    return registration;
  }

  async markRegistrationAlegraSynced(
    userId: string,
    eventSlug: string,
  ): Promise<void> {
    await this.eventRegistrationModel.updateOne(
      { userId, eventSlug },
      { $set: { alegraStockSynced: true } },
    );
  }

  async markCourseEnrollmentAlegraSynced(
    userId: string,
    courseSlug: string,
  ): Promise<void> {
    await this.coursesService.markCourseEnrollmentAlegraSynced(
      userId,
      courseSlug,
    );
  }

  async acceptWaiver(
    userId: string,
    eventSlug: string,
    clientIp?: string,
  ): Promise<EventRegistrationDocument> {
    return executeAcceptWaiver(
      this.eventRegistrationModel,
      userId,
      eventSlug,
      clientIp,
      this.logger,
    );
  }

  async submitCompanionData(
    userId: string,
    eventSlug: string,
    dto: SubmitCompanionDto,
  ): Promise<EventRegistrationDocument> {
    return executeSubmitCompanionData(
      this.eventRegistrationModel,
      userId,
      eventSlug,
      dto,
      this.logger,
    );
  }

  async linkPayment(
    userId: string,
    eventSlug: string,
    transactionReference: string,
  ): Promise<EventRegistrationDocument> {
    const registration = await executeLinkPayment(
      this.eventModel,
      this.eventRegistrationModel,
      userId,
      eventSlug,
      transactionReference,
      this.logger,
    );

    if (registration.paymentConfirmed) {
      dispatchEventTicketIfEligible(registration, eventSlug, {
        eventModel: this.eventModel,
        eventRegistrationModel: this.eventRegistrationModel,
        userModel: this.userModel,
        birdEmailService: this.birdEmailService,
        configService: this.configService,
        logger: this.logger,
      });
    }

    return registration;
  }

  async getRegistration(userId: string, eventSlug: string) {
    const reg = await this.eventRegistrationModel.findOne({
      userId,
      eventSlug,
    });
    if (reg && ensureRegistrationCheckInCode(reg, eventSlug, userId)) {
      await reg.save();
    }
    return reg;
  }

  async getRegistrationsByUser(userId: string) {
    const regs = await this.eventRegistrationModel
      .find({ userId })
      .sort({ createdAt: -1 })
      .limit(200);

    const pendingSaves = regs
      .filter((reg) =>
        ensureRegistrationCheckInCode(reg, reg.eventSlug, userId),
      )
      .map((reg) => reg.save());

    if (pendingSaves.length > 0) {
      await Promise.all(pendingSaves);
    }
    return regs;
  }

  async getUpcomingEvents(limit: number = 6) {
    return queryUpcomingEvents(this.eventModel, this.kvCache, limit);
  }

  async getFeaturedEvents(limit: number = 3) {
    return queryFeaturedEvents(this.eventModel, this.kvCache, limit);
  }

  async getEventBySlug(slug: string) {
    return queryEventBySlug(this.eventModel, this.kvCache, slug);
  }

  async getInternalEventForInvoicing(slug: string) {
    return this.eventModel
      .findOne({ slug })
      .select("slug title alegraItemId alegraWarehouseId")
      .lean();
  }

  async getInternalCourseForInvoicing(slug: string) {
    return this.coursesService.getInternalCourseForInvoicing(slug);
  }

  async getAvailableCourses(limit: number = 6) {
    return this.coursesService.getAvailableCourses(limit);
  }

  async getCourseBySlug(slug: string) {
    return this.coursesService.getCourseBySlug(slug);
  }

  async getEventStats() {
    return queryEventStats(this.eventModel, this.courseModel, this.kvCache);
  }

  async cancelRegistration(userId: string, eventSlug: string) {
    const res = await executeCancelRegistration(
      this.eventModel,
      this.eventRegistrationModel,
      this.notificationsService,
      userId,
      eventSlug,
      this.logger,
    );
    await invalidateAllEventCaches(this.kvCache, eventSlug);

    if (this.inventorySyncService && res.hadAlegraStockSynced) {
      const event = await this.eventModel.findOne({ slug: eventSlug }).lean();
      if (event?.alegraItemId && event.alegraSyncEnabled !== false) {
        await this.inventorySyncService
          .adjustAlegraItemStockDelta({
            entityType: InventoryEntityType.EVENT,
            entitySlug: event.slug,
            entityName: event.title,
            alegraItemId: event.alegraItemId,
            alegraWarehouseId: event.alegraWarehouseId ?? null,
            type: "in",
            quantity: res.seatCount,
            referenceType: InventoryReferenceType.EVENT_REGISTRATION,
            referenceId: `${eventSlug}:${userId}`,
            notes: `Cupo liberado por cancelación de inscripción (${event.slug})`,
          })
          .catch(() => {});
      }
    }
    return { message: res.message };
  }

  async enrollInCourse(
    userId: string,
    courseSlug: string,
    membershipLevel: string | null,
  ): Promise<{ enrollment: CourseEnrollmentDocument; pricing: CoursePricing }> {
    return this.coursesService.enrollInCourse(
      userId,
      courseSlug,
      membershipLevel,
    );
  }

  calculateCoursePricing(
    course: CoursePricingInput,
    membershipLevel: string | null,
  ): CoursePricing {
    return this.coursesService.calculateCoursePricing(course, membershipLevel);
  }

  async cancelCourseEnrollment(userId: string, courseSlug: string) {
    return this.coursesService.cancelCourseEnrollment(userId, courseSlug);
  }

  async updateCourseProgress(
    userId: string,
    courseSlug: string,
    progress: number,
  ) {
    return this.coursesService.updateCourseProgress(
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
    return this.coursesService.linkCoursePayment(
      userId,
      courseSlug,
      transactionReference,
    );
  }

  async getMyEnrollments(userId: string, includeCancelled = false) {
    return this.coursesService.getMyEnrollments(userId, includeCancelled);
  }

  async getEnrollmentByUserAndCourse(userId: string, courseSlug: string) {
    return this.coursesService.getEnrollmentByUserAndCourse(userId, courseSlug);
  }

  async sweepStaleRegistrations(now: Date = new Date()) {
    return executeSweepStaleRegistrations(
      this.eventModel,
      this.eventRegistrationModel,
      this.courseModel,
      this.courseEnrollmentModel,
      now,
      this.logger,
    );
  }
}
