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
import { executeSweepStaleRegistrations } from "./events-sweep.helpers";
import { ConfigService } from "@nestjs/config";
import { User, UserDocument } from "../users/schemas/user.schema";
import { BirdEmailService } from "../bird/bird-email.service";
import { dispatchEventTicketIfEligible } from "./events-ticket-dispatch.helper";
import type { CoursePricing } from "./events.constants";
import type { CoursePricingInput } from "./events-course-pricing.helpers";
import { InventorySyncService } from "../inventory/inventory-sync.service";
import {
  findAndHydrateRegistration,
  findAndHydrateUserRegistrations,
  orchestrateEventCancellation,
  orchestrateEventConfirmation,
  orchestrateEventRegistration,
} from "./events-alegra-sync.helper";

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

  private dispatchTicket(
    registration: EventRegistrationDocument,
    eventSlug: string,
  ): void {
    dispatchEventTicketIfEligible(registration, eventSlug, {
      eventModel: this.eventModel,
      eventRegistrationModel: this.eventRegistrationModel,
      userModel: this.userModel,
      birdEmailService: this.birdEmailService,
      configService: this.configService,
      logger: this.logger,
    });
  }

  async registerForEvent(
    userId: string,
    dto: RegisterEventDto,
    membershipLevel: string | null,
  ): Promise<EventRegistrationDocument> {
    return orchestrateEventRegistration({
      eventModel: this.eventModel,
      eventRegistrationModel: this.eventRegistrationModel,
      kvCache: this.kvCache,
      inventorySyncService: this.inventorySyncService,
      logger: this.logger,
      userId,
      dto,
      membershipLevel,
      dispatchTicket: (reg, slug) => this.dispatchTicket(reg, slug),
    });
  }

  async confirmRegistration(
    userId: string,
    eventSlug: string,
  ): Promise<EventRegistrationDocument> {
    return orchestrateEventConfirmation({
      eventModel: this.eventModel,
      eventRegistrationModel: this.eventRegistrationModel,
      inventorySyncService: this.inventorySyncService,
      logger: this.logger,
      userId,
      eventSlug,
      dispatchTicket: (reg, slug) => this.dispatchTicket(reg, slug),
    });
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
      this.dispatchTicket(registration, eventSlug);
    }
    return registration;
  }

  async getRegistration(userId: string, eventSlug: string) {
    return findAndHydrateRegistration(
      this.eventRegistrationModel,
      userId,
      eventSlug,
    );
  }

  async getRegistrationsByUser(userId: string) {
    return findAndHydrateUserRegistrations(this.eventRegistrationModel, userId);
  }

  async getUpcomingEvents(limit = 6) {
    return queryUpcomingEvents(this.eventModel, this.kvCache, limit);
  }

  async getFeaturedEvents(limit = 3) {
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

  async getAvailableCourses(limit = 6) {
    return this.coursesService.getAvailableCourses(limit);
  }

  async getCourseBySlug(slug: string) {
    return this.coursesService.getCourseBySlug(slug);
  }

  async getEventStats() {
    return queryEventStats(this.eventModel, this.courseModel, this.kvCache);
  }

  async cancelRegistration(userId: string, eventSlug: string) {
    return orchestrateEventCancellation({
      eventModel: this.eventModel,
      eventRegistrationModel: this.eventRegistrationModel,
      notificationsService: this.notificationsService,
      kvCache: this.kvCache,
      inventorySyncService: this.inventorySyncService,
      logger: this.logger,
      userId,
      eventSlug,
    });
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
