import { BadRequestException } from "@nestjs/common";
import { plainToInstance } from "class-transformer";
import { validate } from "class-validator";
import { RegisterEventDto } from "./dto/register-event.dto";
import {
  determineMembershipStatus,
  validateConfirmationPrerequisites,
} from "./events-registration.helpers";
import { calculateCoursePricing } from "./events-course-pricing.helpers";
import type { EventDocument } from "./schemas/event.schema";
import type { EventRegistrationDocument } from "./schemas/event-registration.schema";
import { CreateEventDto } from "../admin/dto/create-event.dto";
import { CreateCourseDto } from "../admin/dto/create-course.dto";

describe("Events & Courses paid-only non-member policy (no self-managed)", () => {
  describe("RegisterEventDto", () => {
    it("accepts managed registrationType", async () => {
      const dto = plainToInstance(RegisterEventDto, {
        eventSlug: "rodada-cundinamarca",
        registrationType: "managed",
        attendanceMode: "solo",
      });
      const errors = await validate(dto);
      expect(errors).toHaveLength(0);
    });

    it("rejects self-managed registrationType", async () => {
      const dto = plainToInstance(RegisterEventDto, {
        eventSlug: "rodada-cundinamarca",
        registrationType: "self-managed",
        attendanceMode: "solo",
      });
      const errors = await validate(dto);
      expect(errors.length).toBeGreaterThan(0);
      expect(errors[0].property).toBe("registrationType");
    });
  });

  describe("determineMembershipStatus", () => {
    const baseEvent = {
      membersFree: true,
      nonMemberPrice: 120000,
      companionPrice: 60000,
    } as EventDocument;

    const managedSoloDto: RegisterEventDto = {
      eventSlug: "rodada-test",
      registrationType: "managed",
      attendanceMode: "solo",
    };

    it("preserves free access (active-member) for active Legend members when membersFree is true", () => {
      expect(determineMembershipStatus(true, managedSoloDto, baseEvent)).toBe(
        "active-member",
      );
    });

    it("marks members as member-paid when membersFree is false", () => {
      expect(
        determineMembershipStatus(true, managedSoloDto, {
          ...baseEvent,
          membersFree: false,
        } as EventDocument),
      ).toBe("member-paid");
    });

    it("always marks non-members as non-member-paid when nonMemberPrice > 0", () => {
      expect(determineMembershipStatus(false, managedSoloDto, baseEvent)).toBe(
        "non-member-paid",
      );
    });

    it("throws when a non-member tries to register on an event without positive nonMemberPrice", () => {
      expect(() =>
        determineMembershipStatus(false, managedSoloDto, {
          ...baseEvent,
          nonMemberPrice: 0,
        } as EventDocument),
      ).toThrow(BadRequestException);
    });

    it("throws if registrationType is self-managed", () => {
      expect(() =>
        determineMembershipStatus(
          false,
          { ...managedSoloDto, registrationType: "self-managed" },
          baseEvent,
        ),
      ).toThrow(BadRequestException);
    });
  });

  describe("validateConfirmationPrerequisites", () => {
    it("allows free confirmation for active-member solo", () => {
      const reg = {
        membershipStatus: "active-member",
        attendanceMode: "solo",
        paymentConfirmed: false,
      } as EventRegistrationDocument;
      expect(() => validateConfirmationPrerequisites(reg)).not.toThrow();
    });

    it("requires payment for non-member-paid and any legacy non-member-free", () => {
      const unpaidNonMember = {
        membershipStatus: "non-member-paid",
        attendanceMode: "solo",
        paymentConfirmed: false,
        waiverAccepted: true,
      } as EventRegistrationDocument;
      expect(() => validateConfirmationPrerequisites(unpaidNonMember)).toThrow(
        BadRequestException,
      );

      const legacyFree = {
        membershipStatus: "non-member-free",
        attendanceMode: "solo",
        paymentConfirmed: false,
        waiverAccepted: true,
      } as EventRegistrationDocument;
      expect(() => validateConfirmationPrerequisites(legacyFree)).toThrow(
        BadRequestException,
      );
    });
  });

  describe("calculateCoursePricing", () => {
    it("keeps virtual courses free for active Legend members when membersFree is true", () => {
      const pricing = calculateCoursePricing(
        {
          nonMemberPrice: 150000,
          format: "virtual",
          membersFree: true,
          memberSemipresencialDiscount: 25,
          memberPresencialDiscount: 20,
        },
        "Legend",
      );
      expect(pricing).toEqual({
        amount: 0,
        tier: "course-member-virtual",
        requiresPayment: false,
      });
    });

    it("always requires payment for non-members even if nonMemberPrice is 0", () => {
      const pricing = calculateCoursePricing(
        {
          nonMemberPrice: 0,
          format: "virtual",
          membersFree: true,
          memberSemipresencialDiscount: 25,
          memberPresencialDiscount: 20,
        },
        null,
      );
      expect(pricing.tier).toBe("course-non-member");
      expect(pricing.requiresPayment).toBe(true);
    });
  });

  describe("Admin DTO pricing validation", () => {
    it("rejects nonMemberPrice <= 0 on CreateEventDto and CreateCourseDto", async () => {
      const eventDto = plainToInstance(CreateEventDto, {
        slug: "rodada-pagada",
        title: "Rodada Pagada",
        subtitle: "Subtitulo",
        date: "2027-01-15T06:00:00.000Z",
        location: "Bogotá",
        nonMemberPrice: 0,
      });
      const eventErrors = await validate(eventDto);
      expect(eventErrors.some((e) => e.property === "nonMemberPrice")).toBe(
        true,
      );

      const courseDto = plainToInstance(CreateCourseDto, {
        slug: "curso-pagado",
        title: "Curso Pagado",
        subtitle: "Subtitulo",
        nonMemberPrice: 0,
      });
      const courseErrors = await validate(courseDto);
      expect(courseErrors.some((e) => e.property === "nonMemberPrice")).toBe(
        true,
      );
    });
  });
});
