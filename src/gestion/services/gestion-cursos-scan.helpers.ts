import { BadRequestException } from "@nestjs/common";
import { randomBytes } from "node:crypto";
import { Model } from "mongoose";
import type { CourseDocument } from "../../events/schemas/course.schema";
import type { CourseEnrollmentDocument } from "../../events/schemas/course-enrollment.schema";
import { deriveGestionAttendee } from "./gestion-checkin.helpers";
import {
  applyCourseCheckIn,
  type GestionActor,
  type UpdateCourseProgressDto,
} from "./gestion-cursos.helpers";

export function validateCourseCheckInPrerequisites(
  course: CourseDocument,
  enrollment: CourseEnrollmentDocument,
): void {
  // M-03: Enforce consistent cancellation and payment checks across check-in routes.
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
}

function buildAlreadyCheckedInCourseResponse(
  target: CourseEnrollmentDocument,
  attendee: { name: string; email?: string; phone: string },
) {
  return {
    success: false,
    alreadyCheckedIn: true,
    message: `Asistencia ya confirmada previamente (${
      target.attendedAt
        ? new Date(target.attendedAt).toLocaleTimeString("es-CO", {
            hour: "2-digit",
            minute: "2-digit",
          })
        : "en campo"
    }).`,
    attendee: {
      name: attendee.name,
      email: attendee.email,
      phone: attendee.phone,
      checkInCode: target.checkInCode,
      attendedAt: target.attendedAt,
      checkedInByName: target.checkedInByName,
    },
    enrollment: target,
  };
}

export async function processCourseScanCheckIn(
  enrollmentModel: Model<CourseEnrollmentDocument>,
  enrollment: CourseEnrollmentDocument,
  userDoc: unknown,
  actor: GestionActor,
) {
  const attendee = deriveGestionAttendee(
    userDoc as Record<string, unknown>,
    "Estudiante",
  );

  if (enrollment.attendanceConfirmed) {
    return buildAlreadyCheckedInCourseResponse(enrollment, attendee);
  }

  const { updated, checkedByName } = await applyCourseCheckIn(
    enrollmentModel,
    enrollment,
    actor,
  );
  if (!updated) {
    const latest = await enrollmentModel.findById(enrollment._id);
    if (latest?.status === "CANCELLED") {
      throw new BadRequestException(
        "No se puede confirmar asistencia de una matrícula cancelada.",
      );
    }
    return buildAlreadyCheckedInCourseResponse(latest ?? enrollment, attendee);
  }

  return {
    success: true,
    alreadyCheckedIn: false,
    message: `¡Asistencia confirmada para ${attendee.name}!`,
    attendee: {
      name: attendee.name,
      email: attendee.email,
      phone: attendee.phone,
      checkInCode: updated.checkInCode,
      attendedAt: updated.attendedAt,
      checkedInByName: checkedByName,
    },
    enrollment: updated,
  };
}

export function applyCourseProgressUpdate(
  enrollment: CourseEnrollmentDocument,
  dto: UpdateCourseProgressDto,
): void {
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
}
