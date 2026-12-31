import {
  BadRequestException,
  ConflictException,
  HttpStatus,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from "@nestjs/common";
import { Model } from "mongoose";
import { randomBytes } from "node:crypto";
import { GarageMotorcycleDocument } from "./schemas/garage-motorcycle.schema";
import type { AlliedWorkshopDocument } from "./schemas/allied-workshop.schema";
import { ALLIED_WORKSHOPS } from "./garage.constants";
import {
  MaintenanceLogDocument,
  MaintenanceSource,
} from "./schemas/maintenance-log.schema";
import {
  OdometerLogDocument,
  OdometerSource,
} from "./schemas/odometer-log.schema";
import type { CreateMaintenanceDto } from "./dto/create-maintenance.dto";
import type { AlliedServiceOrderDto } from "./dto/allied-service-order.dto";
import { resolveAlliedWorkshopFromToken } from "./guards/allied-workshop.guard";
import { parseDateOrNull } from "./garage-calc.helpers";
import {
  AuditSeverity,
  type SecurityAuditService,
} from "../common/audit/security-audit.service";

const ONE_DAY_MS = 24 * 60 * 60 * 1000;

export interface AlliedOrderAuditContext {
  requestId?: string;
  clientIp?: string;
  method?: string;
  path?: string;
  userAgent?: string | null;
}

function normalizePlateForComparison(plate: string): string {
  return plate
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "");
}

function resolveVerifiedWorkshopName(
  authenticatedWorkshopName: string | undefined,
  dto: AlliedServiceOrderDto,
  logger: Logger,
): string {
  if (authenticatedWorkshopName?.trim()) {
    return authenticatedWorkshopName.trim();
  }

  const provided = dto.workshopAuthToken?.trim() ?? "";
  if (!provided) {
    throw new UnauthorizedException(
      "Token de autorización de taller aliado requerido",
    );
  }

  const { configured, workshopName } = resolveAlliedWorkshopFromToken(provided);
  if (!configured) {
    logger.error(
      "ALLIED_WORKSHOP_TOKENS no está configurado en el entorno — rechazando orden de taller aliado.",
    );
    throw new UnauthorizedException(
      "Servicio de talleres aliados no configurado o deshabilitado.",
    );
  }
  if (!workshopName) {
    throw new UnauthorizedException(
      "Token de autorización de taller aliado inválido",
    );
  }
  return workshopName;
}

export async function executeCreateMaintenance(
  motorcycleModel: Model<GarageMotorcycleDocument>,
  maintenanceModel: Model<MaintenanceLogDocument>,
  userId: string,
  motorcycleId: string,
  dto: CreateMaintenanceDto,
) {
  const parsedDate = parseDateOrNull(dto.date);
  if (!parsedDate) {
    throw new BadRequestException("La fecha de mantenimiento no es válida.");
  }
  if (parsedDate.getTime() > Date.now() + ONE_DAY_MS) {
    throw new BadRequestException(
      "La fecha de mantenimiento no puede ser superior a 1 día en el futuro.",
    );
  }

  const moto = await motorcycleModel.findOne({ _id: motorcycleId, userId });
  if (!moto) {
    throw new NotFoundException("Motocicleta no encontrada");
  }

  const log = new maintenanceModel({
    userId,
    motorcycleId,
    date: parsedDate,
    odometerKm: dto.odometerKm,
    maintenanceType: dto.maintenanceType,
    workshop: dto.workshop.trim(),
    partsChanged: dto.partsChanged ?? [],
    oilType: dto.oilType?.trim() ?? null,
    cost: dto.cost,
    invoiceNumber: dto.invoiceNumber?.trim() ?? null,
    notes: dto.notes?.trim() ?? "",
    isAlliedVerified: false,
    source: MaintenanceSource.MANUAL_USER,
  });

  const saved = await log.save();

  if (dto.odometerKm > moto.currentOdometerKm) {
    moto.currentOdometerKm = dto.odometerKm;
    moto.odometerLastUpdatedAt = parsedDate;
    await moto.save();
  }

  return saved;
}

export interface AlliedServiceOrderDeps {
  motorcycleModel: Model<GarageMotorcycleDocument>;
  maintenanceModel: Model<MaintenanceLogDocument>;
  odometerModel: Model<OdometerLogDocument>;
  logger: Logger;
  securityAudit?: SecurityAuditService;
}

export interface AlliedServiceOrderOptions {
  authenticatedWorkshopName?: string;
  auditContext?: AlliedOrderAuditContext;
}

export async function executeRecordAlliedServiceOrder(
  deps: AlliedServiceOrderDeps,
  dto: AlliedServiceOrderDto,
  options?: AlliedServiceOrderOptions,
) {
  const {
    motorcycleModel,
    maintenanceModel,
    odometerModel,
    logger,
    securityAudit,
  } = deps;
  const { authenticatedWorkshopName, auditContext } = options ?? {};
  // AUD-H05: Never trust client dto.alliedWorkshopName over the server-configured workshop name.
  const effectiveWorkshopName = resolveVerifiedWorkshopName(
    authenticatedWorkshopName,
    dto,
    logger,
  );

  const moto = await motorcycleModel.findOne({
    _id: dto.motorcycleId,
    userId: dto.targetUserId,
  });
  if (!moto) {
    throw new NotFoundException("Motocicleta de miembro no encontrada");
  }

  if (dto.plate?.trim()) {
    const providedPlate = normalizePlateForComparison(dto.plate);
    const motoPlate = normalizePlateForComparison(moto.plate);
    if (!providedPlate || providedPlate !== motoPlate) {
      throw new BadRequestException(
        "La placa proporcionada no coincide con la motocicleta del miembro.",
      );
    }
  }

  const trimmedInvoice = dto.invoiceNumber?.trim() || null;
  if (trimmedInvoice) {
    const duplicate = await maintenanceModel
      .findOne({
        alliedWorkshopName: effectiveWorkshopName,
        invoiceNumber: trimmedInvoice,
      })
      .select("_id")
      .lean();
    if (duplicate) {
      throw new ConflictException(
        "Ya existe una orden de servicio registrada con este número de factura para este taller.",
      );
    }
  }

  const randomSuffix = randomBytes(4).toString("hex").toUpperCase();
  const verificationCode = `BSK-CERT-${new Date().getFullYear()}-${randomSuffix}`;

  const log = new maintenanceModel({
    userId: dto.targetUserId,
    motorcycleId: dto.motorcycleId,
    date: new Date(),
    odometerKm: dto.odometerKm,
    maintenanceType: dto.maintenanceType,
    workshop: effectiveWorkshopName,
    partsChanged: dto.partsChanged,
    oilType: dto.oilType?.trim() ?? null,
    cost: dto.cost,
    invoiceNumber: trimmedInvoice,
    notes: dto.notes?.trim() ?? "Servicio certificado por la red BSK",
    isAlliedVerified: true,
    alliedWorkshopName: effectiveWorkshopName,
    alliedVerificationCode: verificationCode,
    alliedVerifiedAt: new Date(),
    source: MaintenanceSource.ALLIED_CERTIFIED,
  });

  let saved: MaintenanceLogDocument;
  try {
    saved = await log.save();
  } catch (err: unknown) {
    if ((err as { code?: number })?.code === 11000) {
      throw new ConflictException(
        "Ya existe una orden de servicio registrada con este número de factura para este taller.",
      );
    }
    throw err;
  }

  if (dto.odometerKm > moto.currentOdometerKm) {
    moto.currentOdometerKm = dto.odometerKm;
    moto.odometerLastUpdatedAt = new Date();
    await moto.save();
    await odometerModel.create({
      userId: dto.targetUserId,
      motorcycleId: dto.motorcycleId,
      odometerKm: dto.odometerKm,
      recordedAt: new Date(),
      source: OdometerSource.SERVICE_ORDER,
      referenceId: verificationCode,
    });
  }

  if (securityAudit) {
    await securityAudit
      .recordEvent({
        requestId: auditContext?.requestId || verificationCode,
        eventType: "ALLIED_WORKSHOP_SERVICE_ORDER",
        severity: AuditSeverity.INFO,
        clientIp: auditContext?.clientIp || "unknown",
        method: auditContext?.method || "POST",
        path: auditContext?.path || "/api/garage/allied/service-order",
        statusCode: HttpStatus.CREATED,
        userId: dto.targetUserId,
        userAgent: auditContext?.userAgent ?? null,
        details: {
          motorcycleId: dto.motorcycleId,
          alliedWorkshopName: effectiveWorkshopName,
          verificationCode,
          invoiceNumber: trimmedInvoice,
          odometerKm: dto.odometerKm,
          cost: dto.cost,
        },
      })
      .catch(() => {});
  }

  logger.log(
    `Allied service order registered: ${verificationCode} for motoId=${String(moto._id)}`,
  );

  return {
    success: true,
    verificationCode,
    log: saved,
  };
}

export async function executeGetAlliedWorkshops(
  alliedWorkshopModel: Model<AlliedWorkshopDocument>,
) {
  const list = await alliedWorkshopModel
    .find({ isActive: true })
    .select("-__v")
    .limit(100)
    .lean()
    .exec();
  return list.length > 0 ? list : ALLIED_WORKSHOPS;
}
