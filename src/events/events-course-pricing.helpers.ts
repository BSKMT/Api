import { CoursePricing, MEMBER_LEVELS } from "./events.constants";

export interface CoursePricingInput {
  nonMemberPrice: number | null;
  format: string;
  membersFree: boolean;
  memberSemipresencialDiscount: number | null;
  memberPresencialDiscount: number | null;
}

function clampNonNegativePrice(value: number | null | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return 0;
  }
  return Math.max(0, Math.round(value));
}

function clampDiscountPercent(
  value: number | null | undefined,
  fallback: number,
): number {
  const raw =
    typeof value === "number" && Number.isFinite(value) ? value : fallback;
  return Math.min(100, Math.max(0, raw));
}

export function calculateCoursePricing(
  course: CoursePricingInput,
  membershipLevel: string | null,
): CoursePricing {
  const isMember = MEMBER_LEVELS.has(membershipLevel ?? "");
  const basePrice = clampNonNegativePrice(course.nonMemberPrice);

  if (!isMember) {
    return {
      amount: basePrice,
      tier: "course-non-member",
      requiresPayment: basePrice > 0,
    };
  }

  // AUD-M05: Honor membersFree on virtual/default courses and clamp discount percentages to [0, 100].
  switch (course.format) {
    case "virtual": {
      const amount = course.membersFree ? 0 : basePrice;
      return {
        amount,
        tier: "course-member-virtual",
        requiresPayment: amount > 0,
      };
    }
    case "semipresencial": {
      const discount = clampDiscountPercent(
        course.memberSemipresencialDiscount,
        25,
      );
      const amount = Math.max(0, Math.round(basePrice * (1 - discount / 100)));
      return {
        amount,
        tier: "course-member-semipresencial",
        requiresPayment: amount > 0,
      };
    }
    case "presencial": {
      const discount = clampDiscountPercent(
        course.memberPresencialDiscount,
        20,
      );
      const amount = Math.max(0, Math.round(basePrice * (1 - discount / 100)));
      return {
        amount,
        tier: "course-member-presencial",
        requiresPayment: amount > 0,
      };
    }
    default: {
      const amount = course.membersFree ? 0 : basePrice;
      return {
        amount,
        tier: "course-member-virtual",
        requiresPayment: amount > 0,
      };
    }
  }
}
