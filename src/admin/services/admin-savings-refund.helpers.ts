import { randomInt } from "node:crypto";
import {
  BadRequestException,
  ForbiddenException,
  Logger,
  NotFoundException,
} from "@nestjs/common";
import { Model } from "mongoose";
import {
  SavingsPlanDocument,
  SavingsPlanStatus,
} from "../../membership/schemas/savings-plan.schema";
import {
  SavingsRefundRequestDocument,
  SavingsRefundStatus,
} from "../../membership/schemas/savings-refund-request.schema";
import { NotificationsService } from "../../notifications/notifications.service";
import {
  NotificationType,
  NotificationPriority,
} from "../../notifications/schemas/notification.schema";
import {
  ReviewSavingsRefundFinanceDto,
  ReviewSavingsLegalDto,
} from "../../membership/dto/savings-plan.dto";
import { parsePositiveInt } from "../../common/utils/pagination.util";
import { sanitizeForLog } from "../../common/utils/log-redact.util";

const savingsRefundLogger = new Logger("AdminSavingsRefundHelpers");

export async function executeListRefundsForFinance(
  refundRequestModel: Model<SavingsRefundRequestDocument>,
  limit?: string | number,
) {
  return refundRequestModel
    .find({
      status: SavingsRefundStatus.PENDING_FINANCE_APPROVAL,
    })
    .populate("userId", "name email phone internalCode")
    .sort({ "consoleReview.reviewedAt": -1 })
    .limit(parsePositiveInt(limit, 50, 100));
}

export async function executeReviewRefundFinance(
  refundRequestModel: Model<SavingsRefundRequestDocument>,
  savingsPlanModel: Model<SavingsPlanDocument>,
  notificationsService: NotificationsService,
  requestId: string,
  dto: ReviewSavingsRefundFinanceDto,
  actorId = "",
) {
  const now = new Date();
  const docRadicado =
    dto.radicadoDocument ||
    `DOC-FIN-${now.getFullYear()}-${randomInt(10000, 100000)}`;

  const nextStatus = dto.approved
    ? SavingsRefundStatus.APPROVED
    : SavingsRefundStatus.REJECTED;

  const filter: Record<string, unknown> = {
    _id: requestId,
    status: SavingsRefundStatus.PENDING_FINANCE_APPROVAL,
  };
  if (actorId) {
    filter["consoleReview.reviewedBy"] = { $ne: actorId };
  }

  const req = await refundRequestModel.findOneAndUpdate(
    filter,
    {
      $set: {
        status: nextStatus,
        financeReview: {
          reviewedBy: actorId,
          reviewedAt: now,
          status: dto.approved ? "approved" : "rejected",
          notes: dto.notes,
          radicadoDocument: docRadicado,
        },
      },
      $push: {
        timeline: {
          timestamp: now,
          actor: "GERENCIA_FINANCIERA",
          action: dto.approved
            ? "APROBACION_Y_DISPERSION_FINANCIERA"
            : "OBJECION_FINANCIERA_RADICADA",
          details: dto.approved
            ? `${dto.notes}. Radicado soporte: ${docRadicado}`
            : `${dto.notes}. Radicado objeción: ${docRadicado}`,
          radicado: docRadicado,
        },
      },
    },
    { returnDocument: "after" },
  );

  if (!req) {
    await throwFinanceReviewConflictError(
      refundRequestModel,
      requestId,
      actorId,
    );
    throw new BadRequestException("No fue posible procesar el reembolso");
  }

  if (dto.approved && req.savingsPlanId) {
    await savingsPlanModel.updateOne(
      { _id: req.savingsPlanId },
      { $set: { status: SavingsPlanStatus.REFUNDED, totalAmountSaved: 0 } },
    );
  }

  await notificationsService.create({
    userId: req.userId,
    type: NotificationType.MEMBERSHIP_PAYMENT_REJECTED,
    title: dto.approved
      ? "¡Reembolso aprobado por Gerencia Financiera!"
      : "Reembolso no autorizado por Gerencia Financiera",
    message: dto.approved
      ? `Tu reembolso por ${req.netRefundAmount.toLocaleString("es-CO")} COP fue autorizado mediante radicado ${docRadicado}. La dispersión bancaria ha sido programada.`
      : `La Gerencia Financiera emitió concepto no favorable bajo radicado ${docRadicado}. Motivo: ${dto.notes}. Tienes derecho a apelar hasta 3 veces saneando estas objeciones.`,
    priority: NotificationPriority.HIGH,
    notifyCategory: "Membresia y pagos",
  });

  return {
    success: true,
    status: req.status,
    radicadoDocument: docRadicado,
    notes: dto.notes,
  };
}

async function throwFinanceReviewConflictError(
  refundRequestModel: Model<SavingsRefundRequestDocument>,
  requestId: string,
  actorId: string,
): Promise<never> {
  const existing = await refundRequestModel
    .findById(requestId)
    .select("status consoleReview.reviewedBy")
    .lean();
  if (!existing) {
    throw new NotFoundException("Solicitud de reembolso no encontrada.");
  }
  if (existing.status !== SavingsRefundStatus.PENDING_FINANCE_APPROVAL) {
    throw new BadRequestException(
      "La solicitud debe ser aprobada en primera instancia antes de la revisión financiera",
    );
  }
  if (
    existing.consoleReview?.reviewedBy &&
    actorId &&
    String(existing.consoleReview.reviewedBy) === String(actorId)
  ) {
    throw new ForbiddenException(
      "El aprobador de segunda instancia no puede ser el mismo que aprobó en primera instancia",
    );
  }
  throw new BadRequestException(
    "La solicitud ya fue procesada o no está disponible para revisión financiera",
  );
}

export async function executeListLegalEscalations(
  refundRequestModel: Model<SavingsRefundRequestDocument>,
  limit?: string | number,
) {
  return refundRequestModel
    .find({
      status: SavingsRefundStatus.LEGAL_ESCALATED,
    })
    .populate("userId", "name email phone internalCode")
    .sort({ "legalEscalation.escalatedAt": -1 })
    .limit(parsePositiveInt(limit, 50, 100));
}

export async function executeReviewLegalEscalation(
  refundRequestModel: Model<SavingsRefundRequestDocument>,
  savingsPlanModel: Model<SavingsPlanDocument>,
  notificationsService: NotificationsService,
  requestId: string,
  dto: ReviewSavingsLegalDto,
  actorId = "",
) {
  const now = new Date();
  const legalRadicado =
    dto.committeeRadicado ||
    `RES-LEG-${now.getFullYear()}-${randomInt(1000, 10000)}`;

  const nextStatus = dto.approved
    ? SavingsRefundStatus.LEGAL_RESOLVED_APPROVED
    : SavingsRefundStatus.LEGAL_RESOLVED_REJECTED;

  const req = await refundRequestModel.findOneAndUpdate(
    {
      _id: requestId,
      status: SavingsRefundStatus.LEGAL_ESCALATED,
    },
    {
      $set: {
        status: nextStatus,
        "legalEscalation.decision": dto.approved ? "approved" : "rejected",
        "legalEscalation.decisionDate": now,
        "legalEscalation.committeeNotes": dto.notes,
        "legalEscalation.committeeRadicado": legalRadicado,
        "legalEscalation.reviewedBy": actorId,
      },
      $push: {
        timeline: {
          timestamp: now,
          actor: "COMITE_LEGAL_BSKMT",
          action: dto.approved
            ? "FALLO_RECONOCIMIENTO_DERECHOS"
            : "FALLO_RATIFICACION_DECISION_BSKMT",
          details: `${dto.notes}. Resolución: ${legalRadicado}`,
          radicado: legalRadicado,
        },
      },
    },
    { returnDocument: "after", strict: false },
  );

  if (!req) {
    const exists = await refundRequestModel.exists({ _id: requestId });
    if (!exists) {
      throw new NotFoundException("Solicitud no encontrada.");
    }
    throw new BadRequestException(
      "La solicitud no se encuentra escalada a revisión jurídica",
    );
  }

  if (dto.approved && req.savingsPlanId) {
    await savingsPlanModel.updateOne(
      { _id: req.savingsPlanId },
      { $set: { status: SavingsPlanStatus.REFUNDED, totalAmountSaved: 0 } },
    );
  }

  savingsRefundLogger.log(
    `Legal escalation reviewed: requestId=${requestId} decision=${dto.approved ? "approved" : "rejected"} radicado=${sanitizeForLog(legalRadicado)} actor=${sanitizeForLog(actorId)}`,
  );

  await notificationsService.create({
    userId: req.userId,
    type: NotificationType.MEMBERSHIP_PAYMENT_REJECTED,
    title: dto.approved
      ? "Fallo favorable: Comité de Asuntos Legales"
      : "Resolución final: Comité de Asuntos Legales",
    message: dto.approved
      ? `El Comité de Asuntos Legales de BSKMT falló a favor de tu solicitud bajo Resolución ${legalRadicado}. Se procederá con la restitución de tus fondos.`
      : `El Comité de Asuntos Legales emitió decisión definitiva ratificando la posición de BSKMT bajo Resolución ${legalRadicado}. Se agota la vía interna. Motivo: ${dto.notes}.`,
    priority: NotificationPriority.HIGH,
    notifyCategory: "Membresia y pagos",
  });

  return { success: true, status: req.status, resolution: legalRadicado };
}
