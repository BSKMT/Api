import { NotFoundException, BadRequestException } from "@nestjs/common";
import { Model } from "mongoose";
import {
  SavingsPlanDocument,
  SavingsPlanStatus,
} from "../../membership/schemas/savings-plan.schema";
import {
  SavingsRefundRequestDocument,
  SavingsRefundStatus,
} from "../../membership/schemas/savings-refund-request.schema";
import { UserDocument, UserRole } from "../../users/schemas/user.schema";
import { NotificationsService } from "../../notifications/notifications.service";
import {
  NotificationType,
  NotificationPriority,
} from "../../notifications/schemas/notification.schema";
import {
  ReviewSavingsExtensionDto,
  ReviewSavingsRefundConsoleDto,
} from "../../membership/dto/savings-plan.dto";
import { parsePositiveInt } from "../../common/utils/pagination.util";

export async function executeListPendingExtensions(
  savingsPlanModel: Model<SavingsPlanDocument>,
  limit?: string | number,
) {
  return savingsPlanModel
    .find({
      status: SavingsPlanStatus.EXTENSION_REQUESTED,
      "extensionRequest.status": "pending",
    })
    .populate("userId", "name email phone internalCode")
    .sort({ "extensionRequest.requestedAt": -1 })
    .limit(parsePositiveInt(limit, 50, 100));
}

export async function executeReviewExtension(
  savingsPlanModel: Model<SavingsPlanDocument>,
  userModel: Model<UserDocument>,
  notificationsService: NotificationsService,
  planId: string,
  dto: ReviewSavingsExtensionDto,
  actorId = "",
  onRejected?: (userId: string) => Promise<void> | void,
) {
  const now = new Date();
  const g2 = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);
  const directorNotes = dto.approved
    ? dto.notes || "Prórroga de 1 mes de gracia aprobada."
    : dto.notes || "Solicitud de prórroga no aprobada.";

  const setUpdate: Record<string, unknown> = dto.approved
    ? {
        status: SavingsPlanStatus.GRACE_PERIOD_2,
        gracePeriod2ExpiresAt: g2,
        "extensionRequest.status": "approved",
        "extensionRequest.reviewedAt": now,
        "extensionRequest.reviewedBy": actorId,
        "extensionRequest.directorNotes": directorNotes,
      }
    : {
        status: SavingsPlanStatus.LAPSED_TEMPORARY,
        "extensionRequest.status": "rejected",
        "extensionRequest.reviewedAt": now,
        "extensionRequest.reviewedBy": actorId,
        "extensionRequest.directorNotes": directorNotes,
      };

  const plan = await savingsPlanModel.findOneAndUpdate(
    {
      _id: planId,
      status: SavingsPlanStatus.EXTENSION_REQUESTED,
      "extensionRequest.status": "pending",
    },
    { $set: setUpdate },
    { returnDocument: "after" },
  );

  if (!plan) {
    const exists = await savingsPlanModel.exists({ _id: planId });
    if (!exists) {
      throw new NotFoundException("Plan de ahorro no encontrado.");
    }
    throw new BadRequestException(
      "El plan no tiene una solicitud de prórroga pendiente.",
    );
  }

  if (dto.approved) {
    await notificationsService.create({
      userId: plan.userId,
      type: NotificationType.MEMBERSHIP_GRACE_PERIOD,
      title: "¡Prórroga de gracia aprobada!",
      message: `La Dirección de Membresías aprobó tu prórroga de 1 mes. Tienes hasta el ${g2.toLocaleDateString("es-CO")} para completar el 100% de tu anualidad.`,
      priority: NotificationPriority.HIGH,
      notifyCategory: "Membresia y pagos",
    });

    return {
      success: true,
      status: "approved",
      gracePeriod2ExpiresAt: g2,
      notes: directorNotes,
    };
  }

  await userModel.updateOne(
    { _id: plan.userId, role: UserRole.MEMBER },
    {
      $set: {
        role: UserRole.USER,
        installmentsPaid: 0,
        renewalInstallmentsPaid: 0,
        membershipLevel: null,
        membershipExpiryDate: null,
        membershipExpired: true,
      },
    },
  );
  await onRejected?.(String(plan.userId));

  await notificationsService.create({
    userId: plan.userId,
    type: NotificationType.MEMBERSHIP_REVOKED,
    title: "Solicitud de prórroga denegada",
    message: `La Dirección de Membresías no aprobó la prórroga adicional. Motivo: ${directorNotes}. Puedes solicitar el reintegro de tus fondos o continuar abonando para la siguiente temporada.`,
    priority: NotificationPriority.HIGH,
    notifyCategory: "Membresia y pagos",
  });

  return {
    success: true,
    status: "rejected",
    notes: directorNotes,
  };
}

export async function executeListRefundsForConsole(
  refundRequestModel: Model<SavingsRefundRequestDocument>,
  limit?: string | number,
) {
  return refundRequestModel
    .find({
      status: {
        $in: [
          SavingsRefundStatus.PENDING_CONSOLE_REVIEW,
          SavingsRefundStatus.APPEALED,
        ],
      },
    })
    .populate("userId", "name email phone internalCode")
    .sort({ createdAt: -1 })
    .limit(parsePositiveInt(limit, 50, 100));
}

export async function executeReviewRefundConsole(
  refundRequestModel: Model<SavingsRefundRequestDocument>,
  notificationsService: NotificationsService,
  requestId: string,
  dto: ReviewSavingsRefundConsoleDto,
  actorId = "",
) {
  const existing = await refundRequestModel
    .findById(requestId)
    .select("radicadoNumber status")
    .lean();
  if (!existing) {
    throw new NotFoundException("Solicitud de reembolso no encontrada.");
  }

  const now = new Date();
  const nextStatus = dto.approved
    ? SavingsRefundStatus.PENDING_FINANCE_APPROVAL
    : SavingsRefundStatus.REJECTED;

  const req = await refundRequestModel.findOneAndUpdate(
    {
      _id: requestId,
      status: {
        $in: [
          SavingsRefundStatus.PENDING_CONSOLE_REVIEW,
          SavingsRefundStatus.APPEALED,
        ],
      },
    },
    {
      $set: {
        status: nextStatus,
        consoleReview: {
          reviewedBy: actorId,
          reviewedAt: now,
          status: dto.approved ? "approved" : "rejected",
          notes: dto.notes,
        },
      },
      $push: {
        timeline: {
          timestamp: now,
          actor: "DIRECCION_MEMBRESIAS",
          action: dto.approved
            ? "AVAL_PRELIMINAR_APROBADO"
            : "RECHAZO_MEMBRESIAS",
          details: dto.notes,
          radicado: existing.radicadoNumber,
        },
      },
    },
    { returnDocument: "after" },
  );

  if (!req) {
    throw new BadRequestException(
      "La solicitud no está pendiente de revisión en primera instancia",
    );
  }

  await notificationsService.create({
    userId: req.userId,
    type: dto.approved
      ? NotificationType.MEMBERSHIP_GRACE_PERIOD
      : NotificationType.MEMBERSHIP_PAYMENT_REJECTED,
    title: dto.approved
      ? "Reembolso: Aval de Membresías emitido"
      : "Reembolso: Observaciones de Membresías",
    message: dto.approved
      ? `La Dirección de Membresías dio concepto favorable a tu radicado ${req.radicadoNumber}. Pasó a autorización de la Gerencia Financiera en New-BSKMT.`
      : `Tu solicitud ${req.radicadoNumber} no fue aprobada por la Dirección de Membresías. Observaciones: ${dto.notes}. Puedes apelar y sanear estas observaciones.`,
    priority: dto.approved
      ? NotificationPriority.MEDIUM
      : NotificationPriority.HIGH,
    notifyCategory: "Membresia y pagos",
  });

  return { success: true, status: req.status, notes: dto.notes };
}
