import { BadRequestException, NotFoundException } from "@nestjs/common";
import { Model } from "mongoose";
import {
  SavingsRefundRequestDocument,
  SavingsRefundStatus,
} from "../schemas/savings-refund-request.schema";
import { NotificationsService } from "../../notifications/notifications.service";
import {
  NotificationType,
  NotificationPriority,
} from "../../notifications/schemas/notification.schema";
import {
  AppealSavingsRefundDto,
  EscalateSavingsLegalDto,
} from "../dto/savings-plan.dto";

export async function executeAppealRefund(
  refundRequestModel: Model<SavingsRefundRequestDocument>,
  notificationsService: NotificationsService,
  userId: string,
  dto: AppealSavingsRefundDto,
) {
  const req = dto.refundRequestId
    ? await refundRequestModel.findOne({
        _id: dto.refundRequestId,
        userId,
      })
    : await refundRequestModel
        .findOne({
          userId,
          status: SavingsRefundStatus.REJECTED,
        })
        .sort({ createdAt: -1 });

  if (!req) {
    throw new NotFoundException("Solicitud de reembolso no encontrada.");
  }

  if (req.status !== SavingsRefundStatus.REJECTED) {
    throw new BadRequestException(
      "Solo puedes apelar solicitudes que hayan sido rechazadas",
    );
  }

  if (req.appealCount >= req.maxAppeals) {
    throw new BadRequestException(
      "Has alcanzado el límite máximo de 3 apelaciones. Puedes elevar tu caso formalmente ante el Comité de Asuntos Legales y Protección del Consumidor de BSKMT.",
    );
  }

  const nextAppealNum = req.appealCount + 1;
  const now = new Date();

  // M-05: Atomic status transition prevents concurrent appeal submission bypassing maxAppeals.
  const updated = await refundRequestModel.findOneAndUpdate(
    {
      _id: req._id,
      status: SavingsRefundStatus.REJECTED,
      appealCount: req.appealCount,
    },
    {
      $set: {
        appealCount: nextAppealNum,
        status: SavingsRefundStatus.APPEALED,
      },
      $push: {
        appeals: {
          appealNumber: nextAppealNum,
          appealedAt: now,
          userExplanation: dto.explanation,
          status: "pending",
        },
        timeline: {
          timestamp: now,
          actor: "USUARIO",
          action: `APELACION_${nextAppealNum}_RADICADA`,
          details: dto.explanation,
          radicado: req.radicadoNumber,
        },
      },
    },
    { returnDocument: "after" },
  );
  if (!updated) {
    throw new BadRequestException(
      "Tu solicitud ya fue apelada o cambió de estado concurrentemente.",
    );
  }

  await notificationsService.create({
    userId,
    type: NotificationType.MEMBERSHIP_GRACE_PERIOD,
    title: `Apelación #${nextAppealNum} radicada`,
    message: `Tu apelación #${nextAppealNum} de 3 para el radicado ${updated.radicadoNumber} fue registrada y entró a revisión de la Dirección de Membresías y Gerencia Financiera.`,
    priority: NotificationPriority.HIGH,
    notifyCategory: "Membresia y pagos",
  });

  return {
    success: true,
    appealNumber: nextAppealNum,
    status: updated.status,
    appealsRemaining: updated.maxAppeals - nextAppealNum,
  };
}

export async function executeEscalateToLegal(
  refundRequestModel: Model<SavingsRefundRequestDocument>,
  notificationsService: NotificationsService,
  userId: string,
  dto: EscalateSavingsLegalDto,
) {
  const req = dto.refundRequestId
    ? await refundRequestModel.findOne({
        _id: dto.refundRequestId,
        userId,
      })
    : await refundRequestModel
        .findOne({
          userId,
          status: SavingsRefundStatus.REJECTED,
        })
        .sort({ createdAt: -1 });

  if (!req) {
    throw new NotFoundException("Solicitud de reembolso no encontrada.");
  }

  if (
    req.appealCount < req.maxAppeals ||
    req.status !== SavingsRefundStatus.REJECTED
  ) {
    throw new BadRequestException(
      "Para acudir al Comité de Asuntos Legales debes haber agotado la instancia de apelaciones ordinarias.",
    );
  }

  const now = new Date();
  const legalEscalation = {
    escalatedAt: now,
    userStatement: dto.statement,
    decision: "none" as const,
    committeeNotes: "",
    committeeRadicado: "",
    decisionDate: null,
  };

  const updated = await refundRequestModel.findOneAndUpdate(
    {
      _id: req._id,
      userId,
      status: SavingsRefundStatus.REJECTED,
      appealCount: { $gte: req.maxAppeals },
    },
    {
      $set: {
        status: SavingsRefundStatus.LEGAL_ESCALATED,
        legalEscalation,
      },
      $push: {
        timeline: {
          timestamp: now,
          actor: "USUARIO",
          action: "ESCALAMIENTO_COMITE_LEGAL",
          details: dto.statement,
          radicado: req.radicadoNumber,
        },
      },
    },
    { returnDocument: "after" },
  );
  if (!updated) {
    throw new BadRequestException(
      "Tu solicitud ya fue escalada al Comité Legal o cambió de estado concurrentemente.",
    );
  }

  await notificationsService.create({
    userId,
    type: NotificationType.MEMBERSHIP_GRACE_PERIOD,
    title: "Caso escalado al Comité Legal BSKMT",
    message: `Tu solicitud ${updated.radicadoNumber} fue formalmente remitida al Comité de Asuntos Legales y Protección del Consumidor de BSKMT para resolución de última instancia.`,
    priority: NotificationPriority.HIGH,
    notifyCategory: "Membresia y pagos",
  });

  return {
    success: true,
    status: updated.status,
    legalEscalation: updated.legalEscalation,
  };
}
