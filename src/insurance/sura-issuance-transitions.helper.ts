import {
  HttpException,
  HttpStatus,
  ServiceUnavailableException,
} from "@nestjs/common";
import { Model, Types } from "mongoose";
import type { GarageMotorcycleDocument } from "../garage/schemas/garage-motorcycle.schema";
import type { NotificationsService } from "../notifications/notifications.service";
import {
  NotificationPriority,
  NotificationType,
} from "../notifications/schemas/notification.schema";
import {
  AuditSeverity,
  type SecurityAuditService,
} from "../common/audit/security-audit.service";
import type { SuraPolicyIssuanceDocument } from "./schemas/sura-policy-issuance.schema";
import type { SuraConfigService } from "./sura-config.service";
import type { SuraIssuanceStatus } from "./sura.types";

export interface SuraIssuancePollResult {
  issuanceId: string;
  status: SuraIssuanceStatus;
  suraEstado: string | null;
  numeroJob: string | null;
  policyNumber: string | null;
  impedimentos: string[];
  isTerminal: boolean;
  garageSynced: boolean;
}

export interface SuraIssuanceTransitionDeps {
  issuanceModel: Model<SuraPolicyIssuanceDocument>;
  motoModel: Model<GarageMotorcycleDocument>;
  suraConfigService: SuraConfigService;
  notificationsService: NotificationsService;
  securityAudit: SecurityAuditService;
}

export async function syncMotorcycleAllRiskIfLinked(
  motoModel: Model<GarageMotorcycleDocument>,
  issuance: SuraPolicyIssuanceDocument,
  assistancePhone: string,
): Promise<boolean> {
  if (issuance.garageSyncedAt) return true;

  let moto: GarageMotorcycleDocument | null = null;
  if (issuance.motorcycleId && Types.ObjectId.isValid(issuance.motorcycleId)) {
    moto = await motoModel.findOne({
      _id: issuance.motorcycleId,
      userId: issuance.userId,
    });
  } else if (issuance.platePreview) {
    moto = await motoModel.findOne({
      userId: issuance.userId,
      plate: issuance.platePreview,
    });
  }

  if (!moto) return false;

  moto.allRiskInsurer = "Seguros SURA";
  moto.allRiskPolicyNumber =
    issuance.policyNumber || issuance.numeroJob || issuance.numeroCotizacion;
  if (issuance.policyEndDate) {
    moto.allRiskExpiryDate = issuance.policyEndDate;
  }
  moto.allRiskAssistancePhone = assistancePhone || "#888";
  await moto.save();

  issuance.garageSyncedAt = new Date();
  return true;
}

export async function handlePollUpstreamFailure(
  issuanceModel: Model<SuraPolicyIssuanceDocument>,
  issuance: SuraPolicyIssuanceDocument,
  upstream: { kind: string; message: string },
  now: Date,
): Promise<SuraIssuancePollResult> {
  if (
    upstream.kind === "not_found" &&
    (issuance.status === "error" || issuance.status === "issuing")
  ) {
    await issuanceModel.findOneAndUpdate(
      { _id: issuance._id, status: { $in: ["error", "issuing"] } },
      {
        $set: {
          status: "expired",
          suraMessage: upstream.message,
          lastPolledAt: now,
        },
        $inc: { pollAttempts: 1 },
      },
    );
    return {
      issuanceId: String(issuance._id),
      status: "expired",
      suraEstado: null,
      numeroJob: null,
      policyNumber: null,
      impedimentos: [],
      isTerminal: true,
      garageSynced: false,
    };
  }

  await issuanceModel.updateOne(
    { _id: issuance._id },
    { $inc: { pollAttempts: 1 }, $set: { lastPolledAt: now } },
  );
  if (upstream.kind === "rate_limited") {
    throw new HttpException(upstream.message, HttpStatus.TOO_MANY_REQUESTS);
  }
  throw new ServiceUnavailableException(upstream.message);
}

export async function handlePolicyIssuedTransition(
  deps: SuraIssuanceTransitionDeps,
  params: {
    previousDoc: SuraPolicyIssuanceDocument;
    issuanceId: string;
    nextPolicyNumber: string | null;
    nextNumeroJob: string | null;
    requestId: string | null;
  },
): Promise<boolean> {
  const {
    previousDoc,
    issuanceId,
    nextPolicyNumber,
    nextNumeroJob,
    requestId,
  } = params;
  let garageSynced = Boolean(previousDoc.garageSyncedAt);
  const latestDoc = await deps.issuanceModel.findById(previousDoc._id);
  if (latestDoc) {
    const config = await deps.suraConfigService.getOrCreateConfig();
    garageSynced = await syncMotorcycleAllRiskIfLinked(
      deps.motoModel,
      latestDoc,
      config.suraAssistancePhone,
    );
    if (garageSynced) {
      await latestDoc.save();
    }
  }

  const policyRef = nextPolicyNumber ? ` (No. ${nextPolicyNumber})` : "";
  const garageNote = garageSynced
    ? " Actualizamos tu Garaje Digital automáticamente."
    : "";

  await deps.notificationsService.create({
    userId: previousDoc.userId,
    type: NotificationType.INSURANCE_POLICY_ISSUED,
    title: "Tu póliza SURA fue expedida",
    message: `Seguros SURA expidió tu póliza ${previousDoc.planName}${policyRef}.${garageNote}`,
    priority: NotificationPriority.HIGH,
    relatedReference: previousDoc.numeroCotizacion,
    notifyCategory: "Seguros",
    metadata: {
      issuanceId: String(previousDoc._id),
      policyNumber: nextPolicyNumber,
      garageSynced,
    },
  });
  await deps.securityAudit.recordEvent({
    requestId: requestId || `poll-${issuanceId}`,
    eventType: "SURA_ISSUANCE_ISSUED",
    severity: AuditSeverity.INFO,
    clientIp: "internal-edge",
    method: "POST",
    path: `/api/internal/insurance/sura/${issuanceId}/poll-status`,
    statusCode: 200,
    userId: previousDoc.userId,
    details: {
      issuanceId: String(previousDoc._id),
      numeroJob: nextNumeroJob,
      garageSynced,
    },
  });

  return garageSynced;
}

export async function handlePolicyImpedimentsTransition(
  deps: SuraIssuanceTransitionDeps,
  params: {
    previousDoc: SuraPolicyIssuanceDocument;
    issuanceId: string;
    impedimentsCount: number;
    requestId: string | null;
  },
): Promise<void> {
  const { previousDoc, issuanceId, impedimentsCount, requestId } = params;
  await deps.notificationsService.create({
    userId: previousDoc.userId,
    type: NotificationType.INSURANCE_ISSUANCE_IMPEDIMENTS,
    title: "Tu solicitud SURA requiere gestión adicional",
    message: `Seguros SURA reportó validaciones pendientes para tu póliza ${previousDoc.planName}. Revisa los detalles en Mis Seguros o solicita apoyo de un asesor BSKMT.`,
    priority: NotificationPriority.HIGH,
    relatedReference: previousDoc.numeroCotizacion,
    notifyCategory: "Seguros",
    metadata: {
      issuanceId: String(previousDoc._id),
      impedimentsCount,
    },
  });
  await deps.securityAudit.recordEvent({
    requestId: requestId || `poll-${issuanceId}`,
    eventType: "SURA_ISSUANCE_IMPEDIMENTS",
    severity: AuditSeverity.WARN,
    clientIp: "internal-edge",
    method: "POST",
    path: `/api/internal/insurance/sura/${issuanceId}/poll-status`,
    statusCode: 200,
    userId: previousDoc.userId,
    details: {
      issuanceId: String(previousDoc._id),
      impedimentsCount,
    },
  });
}
