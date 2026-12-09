import { randomInt } from "node:crypto";
import { BadRequestException, NotFoundException } from "@nestjs/common";
import { Model } from "mongoose";
import {
  SavingsPlanDocument,
  SavingsPlanStatus,
} from "../schemas/savings-plan.schema";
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
  RequestSavingsRefundDto,
  AppealSavingsRefundDto,
  EscalateSavingsLegalDto,
} from "../dto/savings-plan.dto";

const ALLOWED_REFUND_PLAN_STATUSES = new Set<SavingsPlanStatus>([
  SavingsPlanStatus.GRACE_PERIOD_1,
  SavingsPlanStatus.GRACE_PERIOD_2,
  SavingsPlanStatus.LAPSED_TEMPORARY,
]);

export async function executeRequestRefund(
  plan: SavingsPlanDocument,
  savingsPlanModel: Model<SavingsPlanDocument>,
  refundRequestModel: Model<SavingsRefundRequestDocument>,
  notificationsService: NotificationsService,
  userId: string,
  dto: RequestSavingsRefundDto,
) {
  if (
    !ALLOWED_REFUND_PLAN_STATUSES.has(plan.status) ||
    plan.installmentsPaid >= 12
  ) {
    throw new BadRequestException(
      "No es posible solicitar reembolso sobre un plan completado, ya reembolsado o no elegible.",
    );
  }
  if (plan.totalAmountSaved <= 0) {
    throw new BadRequestException(
      "No tienes saldo ahorrado para solicitar reembolso.",
    );
  }

  const existingPending = await refundRequestModel.findOne({
    userId,
    status: {
      $in: [
        SavingsRefundStatus.PENDING_CONSOLE_REVIEW,
        SavingsRefundStatus.PENDING_FINANCE_APPROVAL,
        SavingsRefundStatus.APPEALED,
        SavingsRefundStatus.LEGAL_ESCALATED,
      ],
    },
  });
  if (existingPending) {
    throw new BadRequestException(
      `Ya tienes una solicitud de reembolso en trámite bajo el radicado ${existingPending.radicadoNumber}.`,
    );
  }

  // M-05: Atomically transition plan status BEFORE creating refund request to prevent concurrent duplicate filings.
  const prevStatus = plan.status;
  const claimedPlan = await savingsPlanModel.findOneAndUpdate(
    {
      _id: plan._id,
      status: { $in: Array.from(ALLOWED_REFUND_PLAN_STATUSES) },
      installmentsPaid: { $lt: 12 },
    },
    { $set: { status: SavingsPlanStatus.REFUND_REQUESTED } },
    { returnDocument: "after" },
  );
  if (!claimedPlan) {
    throw new BadRequestException(
      "Tu plan ya tiene una solicitud de reembolso en curso o cambió de estado concurrentemente.",
    );
  }

  const now = new Date();
  const totalSavedAmount = claimedPlan.totalAmountSaved;
  const retentionPercentage = 20;
  const retentionAmount = Math.round(totalSavedAmount * 0.2);
  const netRefundAmount = totalSavedAmount - retentionAmount;

  let radicadoNumber = "";
  let refundRequest: SavingsRefundRequestDocument | null = null;
  try {
    for (let attempt = 0; attempt < 5; attempt++) {
      const radicadoSeq = randomInt(100000, 1000000);
      radicadoNumber = `RAD-BSK-FIN-${claimedPlan.seasonYear}-${radicadoSeq}`;
      try {
        refundRequest = await refundRequestModel.create({
          radicadoNumber,
          userId,
          savingsPlanId: String(claimedPlan._id),
          totalSavedAmount,
          retentionPercentage,
          retentionAmount,
          netRefundAmount,
          bankDetails: {
            bankName: dto.bankName,
            accountType: dto.accountType,
            accountNumber: dto.accountNumber,
            accountHolderName: dto.accountHolderName,
            identificationType: dto.identificationType,
            identificationNumber: dto.identificationNumber,
          },
          status: SavingsRefundStatus.PENDING_CONSOLE_REVIEW,
          consoleReview: {
            status: "none",
            notes: "",
            reviewedBy: "",
            reviewedAt: null,
          },
          financeReview: {
            status: "none",
            notes: "",
            reviewedBy: "",
            reviewedAt: null,
            radicadoDocument: "",
          },
          appealCount: 0,
          maxAppeals: 3,
          appeals: [],
          legalEscalation: { decision: "none" },
          timeline: [
            {
              timestamp: now,
              actor: "USUARIO",
              action: "RADICACION_INICIAL",
              details: `Radicación inicial de reembolso por ${netRefundAmount.toLocaleString("es-CO")} COP (80% de ${totalSavedAmount.toLocaleString("es-CO")} COP ahorrados).`,
              radicado: radicadoNumber,
            },
          ],
        });
        break;
      } catch (innerErr: unknown) {
        if ((innerErr as { code?: number })?.code === 11000 && attempt < 4) {
          continue;
        }
        throw innerErr;
      }
    }
    if (!refundRequest) {
      throw new BadRequestException(
        "No se pudo generar el radicado de reembolso. Intenta nuevamente.",
      );
    }
  } catch (err) {
    await savingsPlanModel
      .updateOne(
        { _id: claimedPlan._id, status: SavingsPlanStatus.REFUND_REQUESTED },
        { $set: { status: prevStatus } },
      )
      .catch(() => {});
    throw err;
  }

  await notificationsService.create({
    userId,
    type: NotificationType.MEMBERSHIP_PAYMENT_REJECTED,
    title: "Solicitud de reembolso radicada",
    message: `Tu solicitud fue radicada con el número ${radicadoNumber}. Se liquidará el 80% (${netRefundAmount.toLocaleString("es-CO")} COP) previa revisión de la Dirección de Membresías y Gerencia Financiera.`,
    priority: NotificationPriority.HIGH,
    metadata: { radicadoNumber, netRefundAmount },
    notifyCategory: "Membresia y pagos",
  });

  return {
    success: true,
    radicadoNumber,
    totalSavedAmount,
    retentionAmount,
    netRefundAmount,
    status: refundRequest.status,
  };
}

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
