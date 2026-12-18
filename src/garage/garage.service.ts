import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ServiceUnavailableException,
  Logger,
  HttpException,
  HttpStatus,
  Optional,
} from "@nestjs/common";
import { createHash } from "node:crypto";
import { InjectModel } from "@nestjs/mongoose";
import { Model, Types } from "mongoose";
import {
  GarageMotorcycle,
  GarageMotorcycleDocument,
} from "./schemas/garage-motorcycle.schema";
import {
  MaintenanceLog,
  MaintenanceLogDocument,
} from "./schemas/maintenance-log.schema";
import {
  OdometerLog,
  OdometerLogDocument,
  OdometerSource,
} from "./schemas/odometer-log.schema";
import {
  AlliedWorkshop,
  AlliedWorkshopDocument,
} from "./schemas/allied-workshop.schema";
import {
  FuelLog,
  FuelLogDocument,
  FuelType,
  RiderLoadType,
  RidingCondition,
} from "./schemas/fuel-log.schema";
import {
  EventRegistration,
  EventRegistrationDocument,
} from "../events/schemas/event-registration.schema";
import {
  Event,
  EventDocument,
  EventStatus,
} from "../events/schemas/event.schema";
import { Order, OrderDocument } from "../shop/schemas/order.schema";
import { UsersService } from "../users/users.service";
import { NotificationsService } from "../notifications/notifications.service";
import { CreateMotorcycleDto } from "./dto/create-motorcycle.dto";
import { UpdateMotorcycleDto } from "./dto/update-motorcycle.dto";
import { UpdateOdometerDto } from "./dto/update-odometer.dto";
import { CreateMaintenanceDto } from "./dto/create-maintenance.dto";
import { AlliedServiceOrderDto } from "./dto/allied-service-order.dto";
import { VerifyRuntDto } from "./dto/verify-runt.dto";
import { CreateFuelLogDto, TripCheckDto } from "./dto/fuel-log.dto";
import {
  computeFuelAndTcoAnalytics,
  resolveFuelAmounts,
} from "./garage-fuel.helpers";
import {
  buildCachedFullDiagnosticFromMoto,
  evaluateFullVerifikCooldown,
  evaluateSimitCooldown,
} from "./verifik-cooldown.helpers";
import {
  evaluatePicoYPlacaForCity,
  listPicoYPlacaDepartments,
} from "./pico-y-placa-colombia.helpers";
import { evaluateTripReadiness } from "./garage-trip-check.helpers";
import { calculatePredictiveHealth } from "./garage-health.helpers";
import { calculateOdometerEstimation } from "./garage-telemetry.helpers";
import {
  RUNT_OWNER_DOC_REQUIRED_MESSAGE,
  VerifikService,
} from "../verifik/verifik.service";
import { isVerifikAuthFailure } from "../verifik/verifik-fetch.helper";
import { KvCacheService } from "../kv/kv-cache.service";
import { ALLIED_WORKSHOPS } from "./garage.constants";
import { executeGetDashboard } from "./garage-dashboard.helpers";
import {
  executeCreateMotorcycle,
  executeUpdateMotorcycle,
  executeUpdateOdometer,
} from "./garage-crud.helpers";
import {
  executeCreateMaintenance,
  executeRecordAlliedServiceOrder,
  type AlliedOrderAuditContext,
} from "./garage-maintenance.helpers";
import {
  AuditSeverity,
  SecurityAuditService,
} from "../common/audit/security-audit.service";
import {
  executeVerifyMotorcycleWithRunt,
  executeSyncMotorcycleWithVerifik,
  extractUserPrimerApellido,
  isVerifikUpstreamFailure,
  matchesVerifiedKycDocument,
  resolveAuthenticatedDriverDocument,
  resolveUserDocumentForRunt,
  type RuntUpstreamErrorReporter,
  type UserDocumentSource,
} from "./garage-runt.helpers";
import {
  normalizeRuntDocumentType,
  normalizeRuntDocumentNumber,
  RUNT_VEHICLE_ALLOWED_DOC_TYPES,
} from "../verifik/verifik-runt.helpers";
import { isActiveLegendMember } from "../common/utils/membership-access.util";
import { sanitizeForLog } from "../common/utils/log-redact.util";
import type {
  VerifikRuntLookupResult,
  VerifikRuntVehicleRecord,
  VerifikFullDiagnosticRecord,
} from "../verifik/verifik.interfaces";

function maskDocumentNumber(doc?: string): string {
  if (!doc) return "***";
  if (doc.length <= 4) return "***";
  return `${"*".repeat(doc.length - 4)}${doc.slice(-4)}`;
}

function parseDateIfValid(val: unknown): Date | null {
  if (typeof val !== "string" || !val.trim()) return null;
  const d = new Date(val);
  return Number.isNaN(d.getTime()) ? null : d;
}

function applyProfileFieldsToMotorcycle(
  moto: GarageMotorcycleDocument,
  p: Record<string, unknown>,
): void {
  const str = (v: unknown) =>
    typeof v === "string" && v.trim() ? v.trim() : undefined;
  moto.brand = str(p.marcaMoto) ?? moto.brand;
  moto.modelLine = str(p.lineaMoto) ?? moto.modelLine;
  moto.year = Number(p.anioMoto) || moto.year || new Date().getFullYear();
  moto.displacementCc = Number(p.cilindraje) || moto.displacementCc || 250;
  moto.color = str(p.colorMoto) ?? moto.color;
  moto.motorcycleType = str(p.tipoMoto) ?? moto.motorcycleType;
  moto.insuranceCompany = str(p.seguroTodoRiesgo) ?? moto.insuranceCompany;
  moto.policyNumber = str(p.polizaNumero) ?? moto.policyNumber;

  const rawDocType =
    str(p.tipoDocumentoPropietario) ??
    str(p.runtDocumentType) ??
    moto.runtDocumentType;
  const docType = normalizeRuntDocumentType(rawDocType);
  const rawHolder =
    str(p.documentoPropietario) ??
    str(p.runtDocumentHolder) ??
    moto.runtDocumentHolder;

  if (rawHolder) {
    moto.runtDocumentHolder = normalizeRuntDocumentNumber(docType, rawHolder);
  }
  moto.runtDocumentType = docType;

  const soat = parseDateIfValid(p.soatVigencia);
  if (soat) moto.soatExpiryDate = soat;

  const rtm = parseDateIfValid(p.tecnomecanicaVigencia);
  if (rtm) moto.rtmExpiryDate = rtm;
}

const VALID_RUNT_PLATE_PATTERN = /^[A-Z0-9]{5,9}$/;

const PROFILE_MOTO_TYPES = [
  "Scooter",
  "Cub",
  "Naked",
  "Sport",
  "Touring",
  "Adventure / Dual Sport",
  "Cruiser",
  "Chopper",
  "Off-road / Cross",
  "Enduro",
  "Trial",
  "Trialero",
  "Sidecar",
] as const;

function resolveProfileMotoType(
  record: VerifikRuntVehicleRecord,
  existingType: unknown,
): string {
  if (typeof existingType === "string") {
    const trimmed = existingType.trim();
    const matchedExisting = PROFILE_MOTO_TYPES.find(
      (opt) => opt.toLowerCase() === trimmed.toLowerCase(),
    );
    if (matchedExisting) return matchedExisting;
  }
  const hint = `${record.classType ?? ""} ${record.modelLine ?? ""}`
    .trim()
    .toLowerCase();
  const matchedHint = PROFILE_MOTO_TYPES.find((opt) =>
    hint.includes(opt.toLowerCase()),
  );
  return matchedHint ?? "Naked";
}

function mapRuntDocTypeToProfileLabel(rawType: string): string {
  switch (normalizeRuntDocumentType(rawType)) {
    case "CC":
      return "Cédula de Ciudadanía";
    case "CE":
      return "Cédula de Extranjería";
    case "PA":
      return "Pasaporte";
    case "NIT":
      return "NIT";
    default:
      return "Cédula de Ciudadanía";
  }
}

function resolveOwnerQueryDocument(
  user: UserDocumentSource,
  dto?: { documentType?: string; documentNumber?: string },
): {
  cleanDocType: string;
  cleanDocNumber: string;
  hasExplicitOwnerDoc: boolean;
  matchesUserKyc: boolean;
} {
  const kycDocType = normalizeRuntDocumentType(
    user.identityVerification?.documentType,
  );
  const kycDocNumber = normalizeRuntDocumentNumber(
    kycDocType,
    user.identityVerification?.documentNumber,
  );

  if (dto?.documentNumber?.trim()) {
    const cleanDocType = normalizeRuntDocumentType(
      dto.documentType?.trim() || kycDocType,
    );
    const cleanDocNumber = normalizeRuntDocumentNumber(
      cleanDocType,
      dto.documentNumber,
    );
    return {
      cleanDocType,
      cleanDocNumber,
      hasExplicitOwnerDoc: true,
      matchesUserKyc: matchesVerifiedKycDocument(
        user,
        cleanDocType,
        cleanDocNumber,
      ),
    };
  }

  return {
    cleanDocType: kycDocType,
    cleanDocNumber: kycDocNumber,
    hasExplicitOwnerDoc: false,
    matchesUserKyc: Boolean(kycDocNumber),
  };
}

function buildVerifiedMotoProfile(
  existingMoto: Record<string, unknown>,
  record: VerifikRuntVehicleRecord,
  cleanDocNumber: string,
  cleanDocType: string,
  runtVerified: boolean,
  ownershipVerified: boolean,
): Record<string, unknown> {
  const fallbackDocType =
    typeof existingMoto.tipoDocumentoPropietario === "string" &&
    existingMoto.tipoDocumentoPropietario.trim()
      ? existingMoto.tipoDocumentoPropietario
      : "CC";
  const resolvedDocType = cleanDocType || fallbackDocType;

  let estadoRunt: string;
  if (ownershipVerified) {
    estadoRunt = "ACTIVO";
  } else if (runtVerified) {
    estadoRunt = "TITULAR_TERCERO";
  } else {
    estadoRunt = "PENDIENTE_PROPIETARIO";
  }

  const motoProfile: Record<string, unknown> = {
    ...existingMoto,
    placaMoto: record.plate,
    marcaMoto: record.brand ?? existingMoto.marcaMoto ?? "",
    lineaMoto: record.modelLine ?? existingMoto.lineaMoto ?? "",
    anioMoto: record.year ? String(record.year) : (existingMoto.anioMoto ?? ""),
    cilindraje: record.displacementCc
      ? String(record.displacementCc)
      : (existingMoto.cilindraje ?? ""),
    colorMoto: record.color ?? existingMoto.colorMoto ?? "",
    tipoMoto: resolveProfileMotoType(record, existingMoto.tipoMoto),
    documentoPropietario:
      (runtVerified ? cleanDocNumber : "") ||
      existingMoto.documentoPropietario ||
      "",
    tipoDocumentoPropietario: mapRuntDocTypeToProfileLabel(resolvedDocType),
    verificadaRunt: runtVerified ? "true" : "false",
    verificadaAt: runtVerified ? new Date().toISOString() : undefined,
    estadoRunt,
  };

  if (record.soat?.expiryDate) {
    motoProfile.soatVigencia = String(record.soat.expiryDate).slice(0, 10);
  }
  if (record.rtm?.expiryDate) {
    motoProfile.tecnomecanicaVigencia = String(record.rtm.expiryDate).slice(
      0,
      10,
    );
  }
  return motoProfile;
}

@Injectable()
export class GarageService {
  private readonly logger = new Logger(GarageService.name);
  private readonly runtWindowMs = 10 * 60 * 1000;
  private readonly runtMaxAttempts = 3;
  private readonly runtLocalAttempts = new Map<string, number[]>();
  private readonly runtInFlight = new Set<string>();

  constructor(
    @InjectModel(GarageMotorcycle.name)
    private readonly motorcycleModel: Model<GarageMotorcycleDocument>,
    @InjectModel(MaintenanceLog.name)
    private readonly maintenanceModel: Model<MaintenanceLogDocument>,
    @InjectModel(OdometerLog.name)
    private readonly odometerModel: Model<OdometerLogDocument>,
    @InjectModel(EventRegistration.name)
    private readonly eventRegistrationModel: Model<EventRegistrationDocument>,
    @InjectModel(Event.name)
    private readonly eventModel: Model<EventDocument>,
    @InjectModel(Order.name)
    private readonly orderModel: Model<OrderDocument>,
    @InjectModel(AlliedWorkshop.name)
    private readonly alliedWorkshopModel: Model<AlliedWorkshopDocument>,
    private readonly usersService: UsersService,
    private readonly verifikService: VerifikService,
    private readonly kvCache: KvCacheService,
    @Optional()
    private readonly securityAuditService?: SecurityAuditService,
    @Optional()
    @InjectModel(FuelLog.name)
    private readonly fuelLogModel?: Model<FuelLogDocument>,
    @Optional()
    private readonly notificationsService?: NotificationsService,
  ) {}

  private async enforceRuntUserThrottle(userId: string): Promise<void> {
    const now = Date.now();
    const cutoff = now - this.runtWindowMs;
    let timestamps = (this.runtLocalAttempts.get(userId) ?? []).filter(
      (t) => t > cutoff,
    );

    if (this.kvCache?.isAvailable()) {
      try {
        const cached = await this.kvCache.get<number[]>(
          `throttle:runt:${userId}`,
          true,
        );
        if (Array.isArray(cached)) {
          const merged = new Set<number>([
            ...timestamps,
            ...cached.filter((t) => typeof t === "number" && t > cutoff),
          ]);
          timestamps = Array.from(merged);
        }
      } catch {
        // Fallback local
      }
    }

    if (timestamps.length >= this.runtMaxAttempts) {
      this.logger.warn(
        `RUNT verification throttle: user ${userId} exceeded ${this.runtMaxAttempts} attempts in 10 min`,
      );
      throw new HttpException(
        "Has superado el límite de consultas RUNT. Espera 10 minutos e intenta de nuevo.",
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }

  private async recordRuntUserAttempt(userId: string): Promise<void> {
    const now = Date.now();
    const cutoff = now - this.runtWindowMs;
    let timestamps = (this.runtLocalAttempts.get(userId) ?? []).filter(
      (t) => t > cutoff,
    );

    if (this.kvCache?.isAvailable()) {
      try {
        const cached = await this.kvCache.get<number[]>(
          `throttle:runt:${userId}`,
          true,
        );
        if (Array.isArray(cached)) {
          const merged = new Set<number>([
            ...timestamps,
            ...cached.filter((t) => typeof t === "number" && t > cutoff),
          ]);
          timestamps = Array.from(merged).sort((a, b) => a - b);
        }
      } catch {
        // Fallback local
      }
    }

    timestamps.push(now);
    this.runtLocalAttempts.set(userId, timestamps);

    if (this.kvCache?.isAvailable()) {
      try {
        const ttlSec = Math.ceil(this.runtWindowMs / 1000);
        await this.kvCache.set(
          `throttle:runt:${userId}`,
          timestamps,
          ttlSec,
          true,
        );
      } catch {
        // Fallback local
      }
    }
  }

  async getDashboard(userId: string, targetMotorcycleId?: string) {
    return executeGetDashboard(
      {
        motorcycleModel: this.motorcycleModel,
        maintenanceModel: this.maintenanceModel,
        odometerModel: this.odometerModel,
        eventRegistrationModel: this.eventRegistrationModel,
        eventModel: this.eventModel,
        orderModel: this.orderModel,
        alliedWorkshopModel: this.alliedWorkshopModel,
        fuelLogModel: this.fuelLogModel,
      },
      this.usersService,
      userId,
      targetMotorcycleId,
    );
  }

  async createMotorcycle(userId: string, dto: CreateMotorcycleDto) {
    const user = await this.usersService.findById(userId);
    if (!user) {
      throw new NotFoundException("Usuario no encontrado");
    }
    const isLegend = isActiveLegendMember(user);
    return executeCreateMotorcycle(
      this.motorcycleModel,
      this.odometerModel,
      userId,
      dto,
      isLegend,
      this.logger,
    );
  }

  async updateMotorcycle(
    userId: string,
    motorcycleId: string,
    dto: UpdateMotorcycleDto,
  ) {
    return executeUpdateMotorcycle(
      this.motorcycleModel,
      this.odometerModel,
      userId,
      motorcycleId,
      dto,
    );
  }

  async deleteMotorcycle(userId: string, motorcycleId: string) {
    const moto = await this.motorcycleModel.findOne({
      _id: motorcycleId,
      userId,
    });
    if (!moto) {
      throw new NotFoundException("Motocicleta no encontrada");
    }

    await this.motorcycleModel.deleteOne({ _id: motorcycleId });
    await this.maintenanceModel.deleteMany({ motorcycleId });
    await this.odometerModel.deleteMany({ motorcycleId });
    if (this.fuelLogModel) {
      await this.fuelLogModel.deleteMany({ motorcycleId });
    }

    return { success: true, message: "Motocicleta eliminada del garaje" };
  }

  async updateOdometer(
    userId: string,
    motorcycleId: string,
    dto: UpdateOdometerDto,
  ) {
    return executeUpdateOdometer(
      this.motorcycleModel,
      this.odometerModel,
      userId,
      motorcycleId,
      dto,
    );
  }

  async createMaintenance(
    userId: string,
    motorcycleId: string,
    dto: CreateMaintenanceDto,
  ) {
    return executeCreateMaintenance(
      this.motorcycleModel,
      this.maintenanceModel,
      userId,
      motorcycleId,
      dto,
    );
  }

  async recordAlliedServiceOrder(
    dto: AlliedServiceOrderDto,
    authenticatedWorkshopName?: string,
    auditContext?: AlliedOrderAuditContext,
  ) {
    return executeRecordAlliedServiceOrder(
      {
        motorcycleModel: this.motorcycleModel,
        maintenanceModel: this.maintenanceModel,
        odometerModel: this.odometerModel,
        logger: this.logger,
        securityAudit: this.securityAuditService,
      },
      dto,
      { authenticatedWorkshopName, auditContext },
    );
  }

  async getAlliedWorkshops() {
    const list = await this.alliedWorkshopModel
      .find({ isActive: true })
      .select("-__v")
      .limit(100)
      .lean()
      .exec();
    return list.length > 0 ? list : ALLIED_WORKSHOPS;
  }

  private async acquireRuntInFlightLock(userId: string): Promise<void> {
    if (this.runtInFlight.has(userId)) {
      throw new HttpException(
        "Ya hay una consulta RUNT en curso para tu cuenta. Espera unos segundos.",
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    if (this.kvCache?.isAvailable()) {
      const existing = await this.kvCache
        .get<{ acquiredAt?: number } | boolean>(`lock:runt:${userId}`, true)
        .catch(() => null);
      const isActiveLock =
        existing === true ||
        (typeof existing === "object" &&
          existing !== null &&
          typeof existing.acquiredAt === "number" &&
          Date.now() - existing.acquiredAt < 30_000);
      if (isActiveLock) {
        throw new HttpException(
          "Ya hay una consulta RUNT en curso para tu cuenta. Espera unos segundos.",
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
      // AUD-H06: Cloudflare KV requires TTL >= 60s; logical 30s lock expiry is tracked inside payload.
      await this.kvCache
        .set(`lock:runt:${userId}`, { acquiredAt: Date.now() }, 60, true)
        .catch(() => {});
    }
    this.runtInFlight.add(userId);
  }

  private async releaseRuntInFlightLock(userId: string): Promise<void> {
    this.runtInFlight.delete(userId);
    if (this.kvCache?.isAvailable()) {
      await this.kvCache.delete(`lock:runt:${userId}`, true).catch(() => {});
    }
  }

  private buildRuntUpstreamReporter(userId: string): RuntUpstreamErrorReporter {
    return ({ plate, reason, upstreamStatus, upstreamCode, path }) => {
      this.securityAuditService
        ?.recordEvent({
          requestId: `runt-${Date.now()}`,
          eventType: "RUNT_VERIFICATION_UPSTREAM_ERROR",
          severity: AuditSeverity.ERROR,
          clientIp: "server",
          method: "POST",
          path,
          statusCode: HttpStatus.SERVICE_UNAVAILABLE,
          userId,
          details: {
            plate: sanitizeForLog(plate),
            reason,
            upstreamStatus: upstreamStatus ?? null,
            upstreamCode: upstreamCode ?? null,
          },
        })
        .catch(() => {});
    };
  }

  async verifyMotorcycleWithRunt(
    userId: string,
    motorcycleId: string,
    dto?: VerifyRuntDto,
  ) {
    const user = await this.usersService.findById(userId);
    if (!user) {
      throw new NotFoundException("Usuario no encontrado");
    }

    const moto = await this.motorcycleModel.findOne({
      _id: motorcycleId,
      userId,
    });
    if (!moto) {
      throw new NotFoundException("Motocicleta no encontrada");
    }

    if (!this.verifikService.isConfigured()) {
      throw new ServiceUnavailableException(
        "El servicio de verificación RUNT no está disponible en este momento.",
      );
    }

    await this.enforceRuntUserThrottle(userId);
    await this.acquireRuntInFlightLock(userId);
    let shouldCountAttempt = true;
    try {
      return await executeVerifyMotorcycleWithRunt(
        this.verifikService,
        user,
        moto,
        dto,
        userId,
        this.logger,
        this.buildRuntUpstreamReporter(userId),
      );
    } catch (err: unknown) {
      if (err instanceof ServiceUnavailableException) {
        shouldCountAttempt = false;
      }
      throw err;
    } finally {
      if (shouldCountAttempt) {
        await this.recordRuntUserAttempt(userId);
      }
      await this.releaseRuntInFlightLock(userId);
    }
  }

  private buildPlateLookupCacheKey(
    userId: string,
    cleanPlate: string,
    cleanDocType: string,
    cleanDocNumber: string,
  ): string {
    const docKey = cleanDocNumber
      ? createHash("sha256").update(cleanDocNumber).digest("hex").slice(0, 12)
      : "plate";
    return `runt:plate:${userId}:${cleanPlate}:${cleanDocType}:${docKey}`;
  }

  private redactUnverifiedPlateRecord(
    res: Extract<VerifikRuntLookupResult, { ok: true }>,
  ): VerifikRuntVehicleRecord {
    if (res.ownershipVerified) {
      return res.record;
    }
    return {
      ...res.record,
      vinOrChassis: null,
      engineNumber: null,
      soat: res.record.soat ? { ...res.record.soat, policyNumber: null } : null,
    };
  }

  private throwPlateLookupFailure(
    userId: string,
    cleanPlate: string,
    res: Extract<VerifikRuntLookupResult, { ok: false }>,
  ): never {
    if (
      isVerifikUpstreamFailure(res.reason) &&
      res.message !== RUNT_OWNER_DOC_REQUIRED_MESSAGE
    ) {
      this.buildRuntUpstreamReporter(userId)({
        plate: cleanPlate,
        reason: res.reason,
        upstreamStatus: res.upstreamStatus ?? null,
        upstreamCode: res.upstreamCode ?? null,
        path: "/api/garage/lookup-plate",
      });
      throw new ServiceUnavailableException(res.message);
    }
    throw new BadRequestException(res.message);
  }

  async lookupVehicleByPlate(
    userId: string,
    plate: string,
    ownerDoc?: { documentType?: string; documentNumber?: string },
  ) {
    const cleanPlate = plate
      .trim()
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, "");
    if (!VALID_RUNT_PLATE_PATTERN.test(cleanPlate)) {
      throw new BadRequestException(
        "La placa debe tener entre 5 y 9 caracteres alfanuméricos.",
      );
    }
    const user = await this.usersService.findById(userId);
    if (!user) {
      throw new NotFoundException("Usuario no encontrado");
    }

    const { cleanDocType, cleanDocNumber, hasExplicitOwnerDoc } =
      resolveOwnerQueryDocument(user, ownerDoc);
    if (
      hasExplicitOwnerDoc &&
      (!RUNT_VEHICLE_ALLOWED_DOC_TYPES.has(cleanDocType) ||
        cleanDocNumber.length < 4)
    ) {
      throw new BadRequestException(
        "El documento del propietario para el RUNT debe ser CC, CE, PA o NIT con al menos 4 caracteres válidos.",
      );
    }

    const cacheKey = this.buildPlateLookupCacheKey(
      userId,
      cleanPlate,
      cleanDocType,
      cleanDocNumber,
    );
    if (this.kvCache?.isAvailable()) {
      const cached = await this.kvCache
        .get<VerifikRuntVehicleRecord>(cacheKey, true)
        .catch(() => null);
      if (cached) {
        return cached;
      }
    }

    const res = await this.resolveRuntLookup(
      userId,
      cleanPlate,
      cleanDocNumber,
      cleanDocType,
    );
    if (!res.ok) {
      this.throwPlateLookupFailure(userId, cleanPlate, res);
    }
    const record = this.redactUnverifiedPlateRecord(res);
    if (this.kvCache?.isAvailable()) {
      await this.kvCache.set(cacheKey, record, 600, true).catch(() => {});
    }
    return record;
  }

  private static readonly MAX_FUEL_LOGS_PER_MOTO = 1_000;
  private static readonly FULL_COOLDOWN_KV_TTL_SEC = 30 * 24 * 60 * 60;
  private static readonly SIMIT_COOLDOWN_KV_TTL_SEC = 15 * 24 * 60 * 60;

  private buildPlateCooldownKey(
    kind: "full" | "simit",
    userId: string,
    plate: string,
  ): string {
    return `verifik:cd:${kind}:${userId}:${plate.trim().toUpperCase()}`;
  }

  private async getPlateCooldownTimestamp(
    kind: "full" | "simit",
    userId: string,
    plate: string,
  ): Promise<string | null> {
    if (!this.kvCache?.isAvailable()) return null;
    const raw = await this.kvCache
      .get<{ syncedAt?: string }>(
        this.buildPlateCooldownKey(kind, userId, plate),
        true,
      )
      .catch(() => null);
    return typeof raw?.syncedAt === "string" ? raw.syncedAt : null;
  }

  private async recordPlateCooldownTimestamp(
    kind: "full" | "simit",
    userId: string,
    plate: string,
    at: Date,
  ): Promise<void> {
    if (!this.kvCache?.isAvailable()) return;
    const ttl =
      kind === "full"
        ? GarageService.FULL_COOLDOWN_KV_TTL_SEC
        : GarageService.SIMIT_COOLDOWN_KV_TTL_SEC;
    await this.kvCache
      .set(
        this.buildPlateCooldownKey(kind, userId, plate),
        { syncedAt: at.toISOString() },
        ttl,
        true,
      )
      .catch(() => {});
  }

  private async evaluateLockedFullCooldown(
    userId: string,
    motorcycleId: string,
  ) {
    const freshMoto = await this.motorcycleModel.findOne({
      _id: motorcycleId,
      userId,
    });
    if (!freshMoto) throw new NotFoundException("Motocicleta no encontrada");
    const lockedPlateTs = await this.getPlateCooldownTimestamp(
      "full",
      userId,
      freshMoto.plate,
    );
    return {
      freshMoto,
      cooldown: evaluateFullVerifikCooldown(
        freshMoto,
        Date.now(),
        lockedPlateTs,
      ),
    };
  }

  private async evaluateLockedSimitCooldown(
    userId: string,
    motorcycleId: string,
  ) {
    const freshMoto = await this.motorcycleModel.findOne({
      _id: motorcycleId,
      userId,
    });
    if (!freshMoto) throw new NotFoundException("Motocicleta no encontrada");
    const lockedPlateTs = await this.getPlateCooldownTimestamp(
      "simit",
      userId,
      freshMoto.plate,
    );
    return {
      freshMoto,
      cooldown: evaluateSimitCooldown(freshMoto, Date.now(), lockedPlateTs),
    };
  }

  async getMotorcycleDiagnostic(userId: string, motorcycleId: string) {
    const user = await this.usersService.findById(userId);
    if (!user) throw new NotFoundException("Usuario no encontrado");

    const moto = await this.motorcycleModel.findOne({
      _id: motorcycleId,
      userId,
    });
    if (!moto) throw new NotFoundException("Motocicleta no encontrada");

    // AUD-H07: Gate secondary paid Verifik diagnostics on prior RUNT verification.
    if (!moto.isRuntVerified) {
      throw new BadRequestException(
        "Debes verificar primero la motocicleta con el RUNT antes de consultar el diagnóstico completo.",
      );
    }

    const cacheKey = `diag:verifik:${userId}:${moto.plate}`;
    if (this.kvCache?.isAvailable()) {
      const cached = await this.kvCache
        .get<VerifikFullDiagnosticRecord>(cacheKey, true)
        .catch(() => null);
      if (cached) {
        return cached;
      }
    }

    // SEC-01: Enforce 30-day Verifik cooldown (with per-plate KV fallback) on GET /diagnostic too.
    const plateCooldownTs = await this.getPlateCooldownTimestamp(
      "full",
      userId,
      moto.plate,
    );
    const preCooldown = evaluateFullVerifikCooldown(
      moto,
      Date.now(),
      plateCooldownTs,
    );
    if (!preCooldown.allowed) {
      return buildCachedFullDiagnosticFromMoto(moto, preCooldown);
    }

    if (!this.verifikService.isConfigured()) {
      throw new ServiceUnavailableException(
        "El servicio de diagnóstico vehicular no está disponible en este momento.",
      );
    }

    await this.enforceRuntUserThrottle(userId);
    await this.acquireRuntInFlightLock(userId);

    let shouldCountAttempt = false;
    try {
      const { freshMoto, cooldown: lockedCooldown } =
        await this.evaluateLockedFullCooldown(userId, motorcycleId);
      if (!lockedCooldown.allowed) {
        return buildCachedFullDiagnosticFromMoto(freshMoto, lockedCooldown);
      }

      const { documentType: docType, documentNumber: docHolder } =
        resolveUserDocumentForRunt(user, undefined, freshMoto);
      const authenticatedDriverDoc = resolveAuthenticatedDriverDocument(user);
      const diagnostic = await this.verifikService.getFullVehicleDiagnostic(
        {
          plate: freshMoto.plate,
          fallbackRecord: {
            plate: freshMoto.plate,
            brand: freshMoto.brand,
            modelLine: freshMoto.modelLine,
            year: freshMoto.year,
            displacementCc: freshMoto.displacementCc,
            color: freshMoto.color,
            vinOrChassis: freshMoto.vinOrEngineNumber ?? undefined,
          },
        },
        docHolder || undefined,
        docType,
        undefined,
        extractUserPrimerApellido(user),
        authenticatedDriverDoc,
      );
      shouldCountAttempt =
        !diagnostic.runtUnavailable ||
        diagnostic.fines.status !== "DESCONOCIDO" ||
        diagnostic.taxes.status !== "DESCONOCIDO" ||
        diagnostic.sinister.status !== "DESCONOCIDO" ||
        diagnostic.valuation.status !== "DESCONOCIDO";
      if (shouldCountAttempt) {
        const syncedNow = new Date();
        freshMoto.fullDiagnosticLastSyncedAt = syncedNow;
        await freshMoto.save();
        await this.recordPlateCooldownTimestamp(
          "full",
          userId,
          freshMoto.plate,
          syncedNow,
        );
      }
      if (!diagnostic.runtUnavailable && this.kvCache?.isAvailable()) {
        await this.kvCache.set(cacheKey, diagnostic, 900, true).catch(() => {});
      }
      return diagnostic;
    } finally {
      if (shouldCountAttempt) {
        await this.recordRuntUserAttempt(userId);
      }
      await this.releaseRuntInFlightLock(userId);
    }
  }

  async syncMotorcycleWithVerifik(
    userId: string,
    motorcycleId: string,
    dto?: VerifyRuntDto,
  ) {
    const user = await this.usersService.findById(userId);
    if (!user) throw new NotFoundException("Usuario no encontrado");

    const moto = await this.motorcycleModel.findOne({
      _id: motorcycleId,
      userId,
    });
    if (!moto) throw new NotFoundException("Motocicleta no encontrada");

    // SEC-01: 30-day cooldown + per-plate KV check prevents plate-swap resets and manual-date bypass.
    const plateCooldownTs = await this.getPlateCooldownTimestamp(
      "full",
      userId,
      moto.plate,
    );
    const cooldown = evaluateFullVerifikCooldown(
      moto,
      Date.now(),
      plateCooldownTs,
    );
    if (!cooldown.allowed) {
      return {
        success: true,
        servedFromCache: true,
        cooldown,
        motorcycle: moto,
        runtUnavailable: false,
        runtMessage: cooldown.message,
      };
    }

    if (!this.verifikService.isConfigured()) {
      throw new ServiceUnavailableException(
        "El servicio de verificación RUNT no está disponible en este momento.",
      );
    }

    await this.enforceRuntUserThrottle(userId);
    await this.acquireRuntInFlightLock(userId);
    let shouldCountAttempt = true;
    try {
      const { freshMoto, cooldown: lockedCooldown } =
        await this.evaluateLockedFullCooldown(userId, motorcycleId);
      if (!lockedCooldown.allowed) {
        shouldCountAttempt = false;
        return {
          success: true,
          servedFromCache: true,
          cooldown: lockedCooldown,
          motorcycle: freshMoto,
          runtUnavailable: false,
          runtMessage: lockedCooldown.message,
        };
      }

      const result = await executeSyncMotorcycleWithVerifik(
        this.verifikService,
        user,
        freshMoto,
        dto,
        userId,
        this.logger,
        this.buildRuntUpstreamReporter(userId),
      );
      if (freshMoto.fullDiagnosticLastSyncedAt) {
        await this.recordPlateCooldownTimestamp(
          "full",
          userId,
          freshMoto.plate,
          new Date(freshMoto.fullDiagnosticLastSyncedAt),
        );
      }
      if (this.kvCache?.isAvailable()) {
        await this.kvCache
          .delete(`diag:verifik:${userId}:${freshMoto.plate}`, true)
          .catch(() => {});
      }
      return {
        ...result,
        servedFromCache: false,
        cooldown: evaluateFullVerifikCooldown(freshMoto),
      };
    } catch (err: unknown) {
      if (err instanceof ServiceUnavailableException) {
        shouldCountAttempt = false;
      }
      throw err;
    } finally {
      if (shouldCountAttempt) {
        await this.recordRuntUserAttempt(userId);
      }
      await this.releaseRuntInFlightLock(userId);
    }
  }

  /**
   * Dedicated single-endpoint SIMIT check protected by a strict 15-day MongoDB + KV cooldown.
   * Never invokes full RUNT/valuation/sinister endpoints, saving >80% in Verifik credits.
   */
  async checkMotorcycleSimit(userId: string, motorcycleId: string) {
    const moto = await this.motorcycleModel.findOne({
      _id: motorcycleId,
      userId,
    });
    if (!moto) throw new NotFoundException("Motocicleta no encontrada");

    const plateCooldownTs = await this.getPlateCooldownTimestamp(
      "simit",
      userId,
      moto.plate,
    );
    const cooldown = evaluateSimitCooldown(moto, Date.now(), plateCooldownTs);
    if (!cooldown.allowed) {
      return {
        success: true,
        servedFromCache: true,
        cooldown,
        finesCount: moto.finesCount ?? 0,
        finesTotalAmount: moto.finesTotalAmount ?? 0,
        finesStatus: moto.finesStatus ?? "DESCONOCIDO",
        finesLastCheckedAt: moto.finesLastCheckedAt,
        finesDetails: moto.finesDetails ?? [],
        message: cooldown.message,
      };
    }

    if (!this.verifikService.isConfigured()) {
      throw new ServiceUnavailableException(
        "El servicio SIMIT no está disponible en este momento.",
      );
    }

    await this.enforceRuntUserThrottle(userId);
    await this.acquireRuntInFlightLock(userId);
    try {
      const { freshMoto, cooldown: lockedCooldown } =
        await this.evaluateLockedSimitCooldown(userId, motorcycleId);
      if (!lockedCooldown.allowed) {
        return {
          success: true,
          servedFromCache: true,
          cooldown: lockedCooldown,
          finesCount: freshMoto.finesCount ?? 0,
          finesTotalAmount: freshMoto.finesTotalAmount ?? 0,
          finesStatus: freshMoto.finesStatus ?? "DESCONOCIDO",
          finesLastCheckedAt: freshMoto.finesLastCheckedAt,
          finesDetails: freshMoto.finesDetails ?? [],
          message: lockedCooldown.message,
        };
      }

      const fines = await this.verifikService.getVehicleFines(freshMoto.plate);
      if (fines.status !== "DESCONOCIDO") {
        const checkedAt = new Date(fines.lastCheckedAt);
        freshMoto.finesCount = fines.totalFines;
        freshMoto.finesTotalAmount = fines.totalAmount;
        freshMoto.finesStatus = fines.status ?? "VERIFICADO";
        freshMoto.finesLastCheckedAt = checkedAt;
        freshMoto.finesDetails = fines.fines as unknown as Record<
          string,
          unknown
        >[];
        await freshMoto.save();
        await this.recordPlateCooldownTimestamp(
          "simit",
          userId,
          freshMoto.plate,
          checkedAt,
        );
        await this.recordRuntUserAttempt(userId);
      }
      return {
        success: true,
        servedFromCache: false,
        cooldown: evaluateSimitCooldown(freshMoto),
        finesCount: freshMoto.finesCount ?? 0,
        finesTotalAmount: freshMoto.finesTotalAmount ?? 0,
        finesStatus: freshMoto.finesStatus ?? "DESCONOCIDO",
        finesLastCheckedAt: freshMoto.finesLastCheckedAt,
        finesDetails: freshMoto.finesDetails ?? [],
        message:
          fines.totalFines > 0
            ? `Se encontraron ${fines.totalFines} comparendo(s) en SIMIT/Movilidad.`
            : "Consulta oficial completada: sin multas registradas.",
      };
    } finally {
      await this.releaseRuntInFlightLock(userId);
    }
  }

  // ── Colombian Methodical Fuel Log & Analytics ─────────────────────────

  async createFuelLog(
    userId: string,
    motorcycleId: string,
    dto: CreateFuelLogDto,
  ) {
    if (!this.fuelLogModel) {
      throw new ServiceUnavailableException(
        "Módulo de tanqueos no disponible en este entorno.",
      );
    }
    const moto = await this.motorcycleModel.findOne({
      _id: motorcycleId,
      userId,
    });
    if (!moto) throw new NotFoundException("Motocicleta no encontrada");

    const existingFuelCount = await this.fuelLogModel.countDocuments({
      userId,
      motorcycleId,
    });
    if (existingFuelCount >= GarageService.MAX_FUEL_LOGS_PER_MOTO) {
      throw new BadRequestException(
        `Has alcanzado el límite de ${GarageService.MAX_FUEL_LOGS_PER_MOTO} tanqueos registrados para esta motocicleta.`,
      );
    }

    const { gallons, pricePerGallonCop, totalCostCop } = resolveFuelAmounts({
      gallons: dto.gallons,
      pricePerGallonCop: dto.pricePerGallonCop,
      totalCostCop: dto.totalCostCop,
    });

    const parsedDate = dto.date ? new Date(dto.date) : new Date();
    if (Number.isNaN(parsedDate.getTime())) {
      throw new BadRequestException("Fecha de tanqueo inválida.");
    }

    const previousFuel = await this.fuelLogModel
      .findOne({ userId, motorcycleId, odometerKm: { $lte: dto.odometerKm } })
      .sort({ odometerKm: -1, date: -1 })
      .lean();
    const tripKm =
      previousFuel && dto.odometerKm > previousFuel.odometerKm
        ? dto.odometerKm - previousFuel.odometerKm
        : null;

    const created = await this.fuelLogModel.create({
      userId,
      motorcycleId,
      date: parsedDate,
      odometerKm: dto.odometerKm,
      tripKm,
      fuelType: dto.fuelType ?? FuelType.CORRIENTE,
      gallons,
      pricePerGallonCop,
      totalCostCop,
      isFullTank: dto.isFullTank ?? true,
      stationBrand: dto.stationBrand?.trim() || "Otra",
      stationName: dto.stationName?.trim() || null,
      municipality: dto.municipality?.trim() || null,
      department: dto.department?.trim() || null,
      lat: typeof dto.lat === "number" ? dto.lat : null,
      lng: typeof dto.lng === "number" ? dto.lng : null,
      ridingCondition: dto.ridingCondition ?? RidingCondition.MIXED,
      loadType: dto.loadType ?? RiderLoadType.SOLO,
      usedAdditive: Boolean(dto.usedAdditive),
      notes: dto.notes?.trim() ?? "",
    });

    if (dto.odometerKm > (moto.currentOdometerKm ?? 0)) {
      moto.currentOdometerKm = dto.odometerKm;
      moto.odometerLastUpdatedAt = new Date();
      await moto.save();
      await this.odometerModel.create({
        userId,
        motorcycleId,
        odometerKm: dto.odometerKm,
        recordedAt: parsedDate,
        source: OdometerSource.MANUAL_QUICK,
        referenceId: String(created._id),
      });
    }

    const [allFuel, allMaint] = await Promise.all([
      this.fuelLogModel
        .find({ userId, motorcycleId })
        .sort({ date: -1, odometerKm: -1 })
        .limit(250)
        .lean(),
      this.maintenanceModel
        .find({ motorcycleId })
        .sort({ date: -1 })
        .limit(200)
        .lean(),
    ]);

    return {
      success: true,
      fuelLog: created,
      analytics: computeFuelAndTcoAnalytics(allFuel, allMaint, moto),
    };
  }

  async listFuelLogs(userId: string, motorcycleId: string) {
    if (!this.fuelLogModel) {
      return { fuelLogs: [], analytics: null };
    }
    const moto = await this.motorcycleModel
      .findOne({ _id: motorcycleId, userId })
      .lean();
    if (!moto) throw new NotFoundException("Motocicleta no encontrada");

    const [fuelLogs, maintLogs] = await Promise.all([
      this.fuelLogModel
        .find({ userId, motorcycleId })
        .sort({ date: -1, odometerKm: -1 })
        .limit(250)
        .lean(),
      this.maintenanceModel
        .find({ motorcycleId })
        .sort({ date: -1 })
        .limit(200)
        .lean(),
    ]);

    return {
      fuelLogs,
      analytics: computeFuelAndTcoAnalytics(fuelLogs, maintLogs, moto),
    };
  }

  async deleteFuelLog(userId: string, motorcycleId: string, fuelLogId: string) {
    if (!this.fuelLogModel) {
      throw new NotFoundException("Registro de tanqueo no encontrado");
    }
    const deleted = await this.fuelLogModel.findOneAndDelete({
      _id: fuelLogId,
      userId,
      motorcycleId,
    });
    if (!deleted) {
      throw new NotFoundException("Registro de tanqueo no encontrado");
    }
    return { success: true, message: "Tanqueo eliminado" };
  }

  // ── Colombian Multi-City Pico y Placa & Pre-Rodada Trip Check ─────────

  getPicoYPlacaCatalog() {
    return {
      departments: listPicoYPlacaDepartments(),
    };
  }

  async evaluatePicoYPlacaForUser(
    userId: string,
    params: {
      motorcycleId?: string;
      plate?: string;
      municipality?: string;
      department?: string;
    },
  ) {
    let plate = params.plate?.trim().toUpperCase() ?? "";
    let municipality = params.municipality?.trim() ?? "";
    let department = params.department?.trim() ?? "";

    if (!plate) {
      if (params.motorcycleId && !Types.ObjectId.isValid(params.motorcycleId)) {
        throw new BadRequestException("ID de motocicleta inválido.");
      }
      const moto = params.motorcycleId
        ? await this.motorcycleModel
            .findOne({ _id: params.motorcycleId, userId })
            .lean()
        : await this.motorcycleModel
            .findOne({ userId })
            .sort({ isPrimary: -1, createdAt: 1 })
            .lean();
      if (moto) {
        plate = moto.plate;
        municipality = municipality || moto.picoYPlacaCity || "Bogotá";
        department = department || moto.picoYPlacaDepartment || "";
      }
    }

    return evaluatePicoYPlacaForCity({
      plate,
      municipality: municipality || "Bogotá",
      department: department || null,
    });
  }

  private parseTripDateRange(dto: TripCheckDto): { dep: Date; ret: Date } {
    const dep = new Date(dto.departureDate);
    const ret = new Date(dto.returnDate);
    if (Number.isNaN(dep.getTime()) || Number.isNaN(ret.getTime())) {
      throw new BadRequestException("Fechas de salida y regreso inválidas.");
    }
    if (ret.getTime() < dep.getTime()) {
      throw new BadRequestException(
        "La fecha de regreso no puede ser anterior a la de salida.",
      );
    }
    return { dep, ret };
  }

  private async resolveTripContextFromEvent(dto: TripCheckDto): Promise<{
    eventTitle: string | null;
    destinationMunicipality: string | null;
    destinationDepartment: string | null;
    distanceKm: number | null;
  }> {
    let eventTitle: string | null = null;
    let destinationMunicipality = dto.destinationMunicipality?.trim() || null;
    const destinationDepartment = dto.destinationDepartment?.trim() || null;
    let distanceKm = dto.distanceKm ?? null;

    const slug = dto.eventSlug?.trim();
    if (!slug) {
      return {
        eventTitle,
        destinationMunicipality,
        destinationDepartment,
        distanceKm,
      };
    }

    // SEC-02: Only expose published/completed public events in pre-trip lookup (never drafts/cancelled).
    const ev = await this.eventModel
      .findOne({
        slug,
        status: { $in: [EventStatus.PUBLISHED, EventStatus.COMPLETED] },
      })
      .lean();
    if (!ev) {
      return {
        eventTitle,
        destinationMunicipality,
        destinationDepartment,
        distanceKm,
      };
    }

    const evRecord = ev as unknown as Record<string, unknown>;
    eventTitle = typeof evRecord.title === "string" ? evRecord.title : null;
    if (!destinationMunicipality && typeof evRecord.location === "string") {
      destinationMunicipality = evRecord.location;
    }
    if (!distanceKm && typeof evRecord.distanceKm === "number") {
      distanceKm = evRecord.distanceKm;
    }
    return {
      eventTitle,
      destinationMunicipality,
      destinationDepartment,
      distanceKm,
    };
  }

  async runTripCheck(userId: string, motorcycleId: string, dto: TripCheckDto) {
    const moto = await this.motorcycleModel
      .findOne({ _id: motorcycleId, userId })
      .lean();
    if (!moto) throw new NotFoundException("Motocicleta no encontrada");

    const { dep, ret } = this.parseTripDateRange(dto);
    const [tripCtx, maintLogs, odoLogs] = await Promise.all([
      this.resolveTripContextFromEvent(dto),
      this.maintenanceModel
        .find({ motorcycleId })
        .sort({ date: -1 })
        .limit(100)
        .lean(),
      this.odometerModel
        .find({ motorcycleId })
        .sort({ recordedAt: -1 })
        .limit(10)
        .lean(),
    ]);

    const odoEst = calculateOdometerEstimation(moto, odoLogs);
    const health = calculatePredictiveHealth(
      moto,
      odoEst.intelligentEstimatedKm,
      odoEst.inferredDailyRate,
      maintLogs,
      true,
    );

    return evaluateTripReadiness({
      moto,
      oilRemainingKm: health.oilRemainingKm,
      departureDate: dep,
      returnDate: ret,
      destinationDepartment: tripCtx.destinationDepartment,
      destinationMunicipality: tripCtx.destinationMunicipality,
      distanceKm: tripCtx.distanceKm,
      eventTitle: tripCtx.eventTitle,
    });
  }

  private async processMotorcycleDocumentAlerts(
    moto: GarageMotorcycleDocument,
    now: number,
  ): Promise<number> {
    if (!this.notificationsService) return 0;
    const thresholds = new Set([30, 15, 7, 1, 0]);
    const sentMap: Record<string, string> = { ...moto.lastAlertSentMap };
    const checks: Array<{ key: string; label: string; date: Date | null }> = [
      { key: "soat", label: "SOAT", date: moto.soatExpiryDate },
      {
        key: "rtm",
        label: "Revisión Técnico-Mecánica (RTM)",
        date: moto.rtmExpiryDate,
      },
      {
        key: "license",
        label: "Licencia de Conducción",
        date: moto.licenseExpiryDate,
      },
      {
        key: "allRisk",
        label: "Seguro Todo Riesgo",
        date: moto.allRiskExpiryDate,
      },
    ];

    let sentForMoto = 0;
    for (const item of checks) {
      if (!item.date) continue;
      const daysLeft = Math.ceil((item.date.getTime() - now) / 86_400_000);
      if (!thresholds.has(daysLeft)) continue;

      const expiryIso = item.date.toISOString().slice(0, 10);
      const dedupeKey = `${item.key}:${daysLeft}d`;
      if (sentMap[dedupeKey] === expiryIso) continue;

      const urgencyText =
        daysLeft === 0
          ? `vence HOY (${expiryIso})`
          : `vence en ${daysLeft} día(s) (${expiryIso})`;

      await this.notificationsService.create({
        userId: moto.userId,
        type: "garage_document_alert",
        title: `Alerta ${item.label} · ${moto.plate}`,
        message: `Tu ${item.label} para ${moto.brand} ${moto.modelLine} (${moto.plate}) ${urgencyText}. Renuévalo a tiempo para rodar sin comparendos.`,
        priority: daysLeft <= 7 ? "high" : "medium",
        relatedReference: String(moto._id),
        notifyCategory: "Garaje y Documentos",
        metadata: {
          motorcycleId: String(moto._id),
          plate: moto.plate,
          documentType: item.key,
          daysLeft,
          expiryDate: expiryIso,
        },
      });
      sentMap[dedupeKey] = expiryIso;
      sentForMoto += 1;
    }

    if (sentForMoto > 0) {
      moto.lastAlertSentMap = sentMap;
      await moto.save();
    }
    return sentForMoto;
  }

  /**
   * Daily $0-Verifik document expiry alert scanner triggered by Cloudflare Edge Cron.
   * Scans MongoDB Atlas dates only (30, 15, 7, 1, 0 days) and deduplicates per expiry date.
   */
  async dispatchDocumentExpiryAlerts(): Promise<{
    scannedMotorcycles: number;
    alertsSent: number;
  }> {
    if (!this.notificationsService) {
      return { scannedMotorcycles: 0, alertsSent: 0 };
    }
    const now = Date.now();
    const horizon = new Date(now + 31 * 86_400_000);
    const pastWindow = new Date(now - 2 * 86_400_000);

    const candidates = await this.motorcycleModel
      .find({
        $or: [
          { soatExpiryDate: { $gte: pastWindow, $lte: horizon } },
          { rtmExpiryDate: { $gte: pastWindow, $lte: horizon } },
          { licenseExpiryDate: { $gte: pastWindow, $lte: horizon } },
          { allRiskExpiryDate: { $gte: pastWindow, $lte: horizon } },
        ],
      })
      .limit(500);

    let alertsSent = 0;
    for (const moto of candidates) {
      alertsSent += await this.processMotorcycleDocumentAlerts(moto, now);
    }

    return { scannedMotorcycles: candidates.length, alertsSent };
  }

  private async resolveProfileMotorcycle(
    userId: string,
    plate: string,
    isLegend: boolean,
  ): Promise<{ moto: GarageMotorcycleDocument | null; isNew: boolean }> {
    const existing = await this.motorcycleModel.findOne({ userId, plate });
    if (existing) {
      return { moto: existing, isNew: false };
    }

    const count = await this.motorcycleModel.countDocuments({ userId });
    if (!isLegend && count >= 1) {
      const primary = await this.motorcycleModel.findOne({
        userId,
        isPrimary: true,
      });
      return { moto: primary, isNew: false };
    }

    const newMoto = new this.motorcycleModel({
      userId,
      plate,
      isPrimary: count === 0,
    });
    return { moto: newMoto, isNew: true };
  }

  private extractPlateString(val: unknown): string {
    if (typeof val === "string") {
      return val;
    }
    if (typeof val === "number") {
      return `${val}`;
    }
    return "";
  }

  async syncMotorcycleFromProfile(userId: string) {
    const user = await this.usersService.findById(userId);
    if (!user?.profile) return null;

    const motoProfile = user.profile["motocicleta"] as
      Record<string, unknown> | undefined;
    if (!motoProfile?.placaMoto) return null;

    const plate = this.extractPlateString(motoProfile.placaMoto)
      .trim()
      .toUpperCase();
    if (!plate) return null;

    const isLegend = isActiveLegendMember(user);
    const { moto, isNew } = await this.resolveProfileMotorcycle(
      userId,
      plate,
      isLegend,
    );
    if (!moto) return null;

    applyProfileFieldsToMotorcycle(moto, motoProfile);
    await moto.save();

    return { success: true, isNew, motorcycle: moto };
  }

  private async resolveRuntLookup(
    userId: string,
    cleanPlate: string,
    cleanDocNumber: string,
    cleanDocType: string,
  ): Promise<VerifikRuntLookupResult> {
    if (
      typeof this.verifikService.isConfigured === "function" &&
      !this.verifikService.isConfigured()
    ) {
      return {
        ok: false,
        reason: "unavailable",
        message:
          "El servicio de verificación RUNT no está disponible en este momento.",
        upstreamCode: "not_configured",
      };
    }

    await this.enforceRuntUserThrottle(userId);
    await this.acquireRuntInFlightLock(userId);
    let shouldCountAttempt = false;
    try {
      let primaryFailure: VerifikRuntLookupResult | null = null;
      const canQueryOwnerBound =
        Boolean(cleanDocNumber) &&
        RUNT_VEHICLE_ALLOWED_DOC_TYPES.has(cleanDocType);

      if (canQueryOwnerBound) {
        const docResult = await this.verifikService.verifyRuntVehicle(
          cleanDocType,
          cleanDocNumber,
          cleanPlate,
        );
        if (
          docResult.ok ||
          isVerifikAuthFailure(docResult.reason) ||
          docResult.reason === "invalid_input" ||
          docResult.reason === "not_found"
        ) {
          shouldCountAttempt =
            docResult.ok ||
            docResult.reason === "not_found" ||
            docResult.reason === "invalid_input";
          return docResult;
        }
        primaryFailure = docResult;
        this.logger.warn(
          `RUNT query with plate ${sanitizeForLog(cleanPlate)} and document ${maskDocumentNumber(cleanDocNumber)} (${cleanDocType}) did not return vehicle: ${sanitizeForLog(docResult.message)}. Falling back to plate-only query.`,
        );
      }

      const plateResult =
        await this.verifikService.verifyRuntVehicleByPlate(cleanPlate);
      if (plateResult.ok) {
        shouldCountAttempt = true;
        return plateResult;
      }
      if (primaryFailure) {
        shouldCountAttempt =
          primaryFailure.reason === "not_found" ||
          primaryFailure.reason === "invalid_input";
        return primaryFailure;
      }
      if (plateResult.reason === "forbidden") {
        shouldCountAttempt = true;
        return {
          ok: false,
          reason: "forbidden",
          message: RUNT_OWNER_DOC_REQUIRED_MESSAGE,
        };
      }
      shouldCountAttempt =
        plateResult.reason === "not_found" ||
        plateResult.reason === "invalid_input";
      return plateResult;
    } finally {
      if (shouldCountAttempt) {
        await this.recordRuntUserAttempt(userId);
      }
      await this.releaseRuntInFlightLock(userId);
    }
  }

  private async findOrCreatePrimaryMotorcycle(
    userId: string,
    plate: string,
    isLegend: boolean,
  ): Promise<GarageMotorcycleDocument> {
    let moto = await this.motorcycleModel.findOne({ userId, plate });
    if (moto) {
      moto.isPrimary = true;
      return moto;
    }

    // AUD-M08: Enforce Free (1) / Legend (10) motorcycle limits in syncPrimaryMotorcycle.
    const count =
      typeof this.motorcycleModel.countDocuments === "function"
        ? await this.motorcycleModel.countDocuments({ userId })
        : 0;
    if (!isLegend && count >= 1) {
      const existingPrimary =
        (await this.motorcycleModel.findOne({ userId, isPrimary: true })) ??
        (await this.motorcycleModel.findOne({ userId }));
      if (existingPrimary) {
        moto = existingPrimary;
        moto.plate = plate;
        moto.isPrimary = true;
      }
    } else if (isLegend && count >= 10) {
      throw new BadRequestException(
        "Has alcanzado el límite máximo de 10 motocicletas en tu garaje Legend.",
      );
    }

    moto ??= new this.motorcycleModel({
      userId,
      plate,
      isPrimary: true,
    });
    return moto;
  }

  private applyRuntSyncMetadata(
    moto: GarageMotorcycleDocument,
    record: VerifikRuntVehicleRecord,
    cleanDocNumber: string,
    cleanDocType: string,
    runtVerified: boolean,
  ): void {
    // H-03: Only mark motorcycle as RUNT verified when document+plate matched (never plate-only).
    moto.isRuntVerified = runtVerified;
    moto.runtVerifiedAt = runtVerified ? new Date() : null;
    if (record.soat?.status) {
      moto.runtSoatStatus = record.soat.status;
    }
    if (record.rtm?.status) {
      moto.runtRtmStatus = record.rtm.status;
    }
    if (runtVerified && cleanDocNumber) {
      moto.runtDocumentHolder = cleanDocNumber;
    }
    if (runtVerified && cleanDocType) {
      moto.runtDocumentType = cleanDocType;
    }
    if (record.rtm?.cdaName) {
      moto.runtCdaName = record.rtm.cdaName;
    }
  }

  private async syncPrimaryMotorcycle(
    userId: string,
    record: VerifikRuntVehicleRecord,
    motoProfile: Record<string, unknown>,
    cleanDocNumber: string,
    cleanDocType: string,
    runtVerified: boolean,
    isLegend: boolean,
  ): Promise<GarageMotorcycleDocument> {
    await this.motorcycleModel.updateMany(
      { userId, plate: { $ne: record.plate }, isPrimary: true },
      { $set: { isPrimary: false } },
    );

    const moto = await this.findOrCreatePrimaryMotorcycle(
      userId,
      record.plate,
      isLegend,
    );
    applyProfileFieldsToMotorcycle(moto, motoProfile);
    this.applyRuntSyncMetadata(
      moto,
      record,
      cleanDocNumber,
      cleanDocType,
      runtVerified,
    );
    await moto.save();
    return moto;
  }

  async verifyAndSyncProfileMotorcycle(
    userId: string,
    dto: { plate: string; documentNumber?: string; documentType?: string },
  ) {
    const cleanPlate = (dto.plate || "")
      .trim()
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, "");
    if (!VALID_RUNT_PLATE_PATTERN.test(cleanPlate)) {
      throw new BadRequestException(
        "La placa debe tener entre 5 y 9 caracteres alfanuméricos.",
      );
    }

    const user = await this.usersService.findById(userId);
    if (!user) {
      throw new NotFoundException("Usuario no encontrado.");
    }
    if (!user.identityVerified) {
      throw new BadRequestException(
        "Debes verificar tu identidad antes de consultar y sincronizar tu motocicleta con el RUNT.",
      );
    }

    // Use the Licencia de Tránsito owner document when provided by the KYC-verified user,
    // defaulting to the user's own verified KYC document; ownershipVerified stays strictly
    // bound to a verified KYC match (H-03).
    const {
      cleanDocType,
      cleanDocNumber,
      hasExplicitOwnerDoc,
      matchesUserKyc,
    } = resolveOwnerQueryDocument(user, dto);

    if (
      hasExplicitOwnerDoc &&
      (!RUNT_VEHICLE_ALLOWED_DOC_TYPES.has(cleanDocType) ||
        cleanDocNumber.length < 4)
    ) {
      throw new BadRequestException(
        "El documento del propietario para el RUNT debe ser CC, CE, PA o NIT con al menos 4 caracteres válidos.",
      );
    }

    const vehicleResult = await this.resolveRuntLookup(
      userId,
      cleanPlate,
      cleanDocNumber,
      cleanDocType,
    );

    if (!vehicleResult.ok) {
      if (
        isVerifikUpstreamFailure(vehicleResult.reason) &&
        vehicleResult.message !== RUNT_OWNER_DOC_REQUIRED_MESSAGE
      ) {
        this.buildRuntUpstreamReporter(userId)({
          plate: cleanPlate,
          reason: vehicleResult.reason,
          upstreamStatus: vehicleResult.upstreamStatus ?? null,
          upstreamCode: vehicleResult.upstreamCode ?? null,
          path: "/api/profile/motorcycle/verify",
        });
        throw new ServiceUnavailableException(
          vehicleResult.message ||
            "El servicio de verificación RUNT no está disponible en este momento.",
        );
      }
      throw new BadRequestException(
        vehicleResult.message ||
          "No se encontraron registros de la motocicleta en el RUNT oficial.",
      );
    }

    const record = vehicleResult.record;
    const runtVerified = vehicleResult.ownershipVerified === true;
    const ownershipVerified = runtVerified && matchesUserKyc;
    const profile = user.profile ?? {};
    const existingMoto =
      (profile["motocicleta"] as Record<string, unknown> | undefined) ?? {};

    const motoProfile = buildVerifiedMotoProfile(
      existingMoto,
      record,
      cleanDocNumber,
      cleanDocType,
      runtVerified,
      ownershipVerified,
    );

    // H-03: Persist via Mongoose document on UsersService (fixes .lean().save() runtime crash).
    const savedUser = await this.usersService.saveProfileMotorcycleSection(
      userId,
      motoProfile,
    );

    const moto = await this.syncPrimaryMotorcycle(
      userId,
      record,
      motoProfile,
      cleanDocNumber,
      cleanDocType,
      runtVerified,
      isActiveLegendMember(user),
    );

    let message: string;
    if (ownershipVerified) {
      message = `¡Motocicleta verificada y sincronizada exitosamente con RUNT! ${record.brand ?? ""} ${record.modelLine ?? ""} (Placa: ${record.plate}). Titularidad confirmada con tu documento KYC y registrada como tu motocicleta principal en el Garaje.`;
    } else if (runtVerified) {
      message = `¡Motocicleta verificada y sincronizada con RUNT! ${record.brand ?? ""} ${record.modelLine ?? ""} (Placa: ${record.plate}). Validada con el documento de la Licencia de Tránsito (titular distinto a tu documento KYC).`;
    } else {
      message = `Motocicleta consultada en RUNT (${record.brand ?? ""} ${record.modelLine ?? ""}, Placa: ${record.plate}). No se confirmó coincidencia de titularidad con tu documento verificado.`;
    }

    return {
      ok: true,
      runtVerified,
      ownershipVerified,
      message,
      profile: savedUser.profile,
      completedSections: savedUser.completedSections,
      profileCompleted: savedUser.profileCompleted,
      motorcycle: moto,
    };
  }
}
