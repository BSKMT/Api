import {
  Injectable,
  Logger,
  BadRequestException,
  ConflictException,
  ServiceUnavailableException,
  Optional,
} from "@nestjs/common";
import { BirdContactService } from "../bird/bird-contact.service";
import { InjectModel } from "@nestjs/mongoose";
import { Model } from "mongoose";
import {
  User,
  UserDocument,
  REQUIRED_PROFILE_SECTIONS,
} from "../users/schemas/user.schema";
import {
  VerifikService,
  VerifikIdentityRecord,
  VerifikDocumentType,
  VerifikDriverLicenseRecord,
} from "../verifik/verifik.service";
import {
  normalizeRuntDocumentNumber,
  normalizeRuntDocumentType,
} from "../verifik/verifik-runt.helpers";
import { maskDocument, sanitizeForLog } from "../common/utils/log-redact.util";
import {
  SecurityAuditService,
  AuditSeverity,
} from "../common/audit/security-audit.service";
import {
  REQUIRES_EXPEDITION_DATE,
  asString,
  mapDocumentType,
  parseOfficialNames,
  mapVerifikTypeToLabel,
  mapOfficialGenderToLabel,
} from "./identity-verification-matcher";
import type {
  DriverLicenseSummary,
  DriverLicenseVerifyResult,
  IdentityVerificationStatus,
  IdentityVerifyResult,
} from "./identity-verification.types";
import {
  toIsoDate,
  evaluateChecks,
  collectFailures,
  buildFailureMessage,
} from "./identity-verification-checks";
import {
  IdentityAttemptThrottle,
  extractAndValidateDocument,
  handleLookupFailure,
  callVerifikService,
  isAutoVerifiableDocumentType,
  mergeDeclaredPersonalForKyc,
} from "./identity-verification.helpers";
import { KvCacheService } from "../kv/kv-cache.service";
import {
  getCertifiedOptionalPersonalFields,
  isSectionValid,
} from "../users/users-profile.helper";
import { VerifyIdentityDto } from "./dto/verify-identity.dto";

export type {
  CheckOutcome,
  DriverLicenseSummary,
  DriverLicenseVerifyResult,
  IdentityCheckResult,
  IdentityVerificationStatus,
  IdentityVerifyResult,
} from "./identity-verification.types";
export { mapDocumentType } from "./identity-verification-matcher";

function applyNameFields(
  updated: Record<string, unknown>,
  filled: string[],
  parsedNames: ReturnType<typeof parseOfficialNames>,
): void {
  updated.primerNombre = parsedNames.primerNombre;
  filled.push("primerNombre");

  updated.segundoNombre = parsedNames.segundoNombre || "";
  if (parsedNames.segundoNombre) {
    filled.push("segundoNombre");
  }

  updated.primerApellido = parsedNames.primerApellido;
  filled.push("primerApellido");

  updated.segundoApellido = parsedNames.segundoApellido || "";
  if (parsedNames.segundoApellido) {
    filled.push("segundoApellido");
  }
}

function applyOfficialPersonalData(
  personal: Record<string, unknown>,
  record: VerifikIdentityRecord,
  verifikType: VerifikDocumentType,
  documentNumber: string,
): {
  updated: Record<string, unknown>;
  filled: string[];
  parsedNames: ReturnType<typeof parseOfficialNames>;
} {
  const updated = { ...personal };
  const filled: string[] = [];
  const parsedNames = parseOfficialNames(record);

  updated.tipoDocumento = mapVerifikTypeToLabel(verifikType);
  updated.numeroDocumento = documentNumber;

  applyNameFields(updated, filled, parsedNames);

  const isoDob = record.dateOfBirth ? toIsoDate(record.dateOfBirth) : null;
  if (isoDob) {
    updated.fechaNacimiento = isoDob;
    filled.push("fechaNacimiento");
  }

  const mappedGender = record.gender
    ? mapOfficialGenderToLabel(record.gender)
    : null;
  if (mappedGender) {
    updated.genero = mappedGender;
    filled.push("genero");
  }

  updated.nacionalidad =
    verifikType === "CC" ? "Colombiana" : updated.nacionalidad || "Extranjera";
  filled.push("nacionalidad");

  return { updated, filled, parsedNames };
}

function resolveExpiryDate(
  catValidUntil?: string | null,
  licExpiryDate?: string | null,
): string | null {
  const rawDate = catValidUntil || licExpiryDate;
  if (!rawDate) return null;
  return toIsoDate(rawDate) ?? rawDate;
}

function applyDriverLicenseRecordToProfile(
  lic: VerifikDriverLicenseRecord,
  fallbackDocNumber: string,
  profile: Record<string, Record<string, unknown>>,
): DriverLicenseSummary | null {
  if (lic.status === "DESCONOCIDO") {
    return null;
  }

  const nowIso = new Date().toISOString();
  const legal = profile["documentacion-legal"] ?? {};

  if (lic.status === "NO_REGISTRA") {
    legal.licenciaVerificadaRunt = "false";
    legal.licenciaEstadoRunt = "NO_REGISTRA";
    legal.licenciaVerificadaAt = nowIso;
    legal.licenciaConduccionCategoria = "No aplica";
    legal.licenciaConduccionNumero = "No registra en RUNT";
    legal.licenciaVigencia = "";
    legal.licenciaRestricciones = "Ninguna";
    legal.licenciaOrganismoTransito = "";
    legal.licenciaCategoriasActivas = "";
    profile["documentacion-legal"] = legal;
    return {
      number: "No registra en RUNT",
      category: "No aplica",
      activeCategories: [],
      expiryDate: null,
      expeditionDate: null,
      authority: null,
      restrictions: "Ninguna",
      status: "NO_REGISTRA",
    };
  }

  const isMotoCategory = (category: string): boolean => {
    const upper = category.trim().toUpperCase();
    return upper === "A2" || upper === "A1" || upper.startsWith("A");
  };
  const isActiveCategory = (status?: string): boolean => {
    const upper = (status ?? "").trim().toUpperCase();
    return upper === "ACTIVA" || upper === "ACTIVO" || upper === "VIGENTE";
  };

  const activeA2 = lic.categories.find(
    (c) =>
      c.category.trim().toUpperCase() === "A2" && isActiveCategory(c.status),
  );
  const activeA1 = lic.categories.find(
    (c) =>
      c.category.trim().toUpperCase() === "A1" && isActiveCategory(c.status),
  );
  const activeMotoCat =
    activeA2 ??
    activeA1 ??
    lic.categories.find(
      (c) => isMotoCategory(c.category) && isActiveCategory(c.status),
    );
  const anyMotoCat = lic.categories.find((c) => isMotoCategory(c.category));
  const activeAnyCat = lic.categories.find((c) => isActiveCategory(c.status));
  const chosenCat =
    activeMotoCat ?? anyMotoCat ?? activeAnyCat ?? lic.categories[0];

  const category = (
    lic.primaryCategory ??
    chosenCat?.category ??
    lic.categories.map((c) => c.category).join(", ")
  )
    .trim()
    .toUpperCase();
  const activeCategories =
    lic.activeCategories && lic.activeCategories.length > 0
      ? lic.activeCategories
      : Array.from(
          new Set(
            lic.categories
              .filter((c) => isActiveCategory(c.status))
              .map((c) => c.category.trim().toUpperCase()),
          ),
        );
  const expiryDate = resolveExpiryDate(chosenCat?.validUntil, lic.expiryDate);
  const expeditionDate = resolveExpiryDate(
    chosenCat?.expeditionDate,
    lic.expeditionDate,
  );
  const licenseNumber =
    chosenCat?.licenceNumber ||
    lic.licenceNumber ||
    lic.documentNumber ||
    fallbackDocNumber;
  const restrictions = chosenCat?.restrictions || lic.restrictions || "Ninguna";
  const authority = chosenCat?.authority || lic.authority || null;

  legal.licenciaConduccionNumero = licenseNumber;
  if (category) {
    legal.licenciaConduccionCategoria = category;
  }
  legal.licenciaVigencia = expiryDate ?? "";
  legal.licenciaRestricciones = restrictions;
  legal.licenciaOrganismoTransito = authority ?? "";
  legal.licenciaCategoriasActivas = activeCategories.join(", ");
  legal.licenciaEstadoRunt = lic.status;
  legal.licenciaVerificadaRunt = "true";
  legal.licenciaVerificadaAt = nowIso;
  profile["documentacion-legal"] = legal;

  return {
    number: licenseNumber,
    category,
    activeCategories,
    expiryDate,
    expeditionDate,
    authority,
    restrictions,
    status: lic.status,
  };
}

async function queryAndApplyDriverLicense(
  verifikService: VerifikService,
  verifikType: string,
  documentNumber: string,
  primerApellido: string | undefined,
  profile: Record<string, Record<string, unknown>>,
  logger: Logger,
): Promise<DriverLicenseSummary | null> {
  try {
    const lic = await verifikService.getDriverLicense(
      verifikType,
      documentNumber,
      primerApellido,
    );
    if (!lic || lic.status === "DESCONOCIDO") {
      return null;
    }
    return applyDriverLicenseRecordToProfile(lic, documentNumber, profile);
  } catch (err) {
    logger.warn(
      `Could not retrieve driver license for doc ${maskDocument(documentNumber)}: ${sanitizeForLog((err as Error).message)}`,
    );
    return null;
  }
}

function buildIdentitySuccessMessage(
  personalSection: Record<string, unknown>,
  certifiedOptionalFields: readonly string[],
): string {
  const dob = personalSection.fechaNacimiento;
  const hasDob = typeof dob === "string" && dob.trim().length > 0;
  if (!hasDob && !certifiedOptionalFields.includes("fechaNacimiento")) {
    return "Tu identidad fue verificada correctamente. Completa tu fecha de nacimiento y pulsa Guardar Datos Personales para finalizar esta sección.";
  }
  return "Tu identidad fue verificada correctamente.";
}

function updateProfileCompletion(user: UserDocument): void {
  const profile = user.profile ?? {};
  let completedSections = [...(user.completedSections ?? [])];

  for (const section of REQUIRED_PROFILE_SECTIONS) {
    const secData = profile[section] ?? {};
    const isValid = isSectionValid(
      section,
      secData,
      Boolean(user.identityVerified),
    );
    if (isValid) {
      if (!completedSections.includes(section)) {
        completedSections.push(section);
      }
    } else {
      completedSections = completedSections.filter((s) => s !== section);
    }
  }

  const profileCompleted =
    REQUIRED_PROFILE_SECTIONS.every((s) => completedSections.includes(s)) &&
    Boolean(user.identityVerified);

  user.completedSections = completedSections;
  user.profileCompleted = profileCompleted;
}

@Injectable()
export class IdentityVerificationService {
  private readonly logger = new Logger(IdentityVerificationService.name);
  private readonly throttle: IdentityAttemptThrottle;
  private readonly licenseThrottle: IdentityAttemptThrottle;

  constructor(
    @InjectModel(User.name) private readonly userModel: Model<UserDocument>,
    private readonly verifikService: VerifikService,
    private readonly kvCache: KvCacheService,
    @Optional() private readonly birdContactService?: BirdContactService,
    @Optional() private readonly securityAudit?: SecurityAuditService,
  ) {
    this.throttle = new IdentityAttemptThrottle(this.kvCache);
    this.licenseThrottle = new IdentityAttemptThrottle(this.kvCache);
  }

  private resolveKycAuditStatus(
    severity: AuditSeverity,
    statusCode?: number,
  ): number {
    if (statusCode !== undefined) {
      return statusCode;
    }
    if (severity === AuditSeverity.INFO) {
      return 200;
    }
    if (severity === AuditSeverity.ERROR) {
      return 503;
    }
    return 400;
  }

  private recordKycAudit(
    eventType: string,
    severity: AuditSeverity,
    userId: string,
    documentNumber: string,
    details?: Record<string, unknown>,
    path = "/api/profile/identity/verify",
    statusCode?: number,
  ): void {
    const resolvedStatus = this.resolveKycAuditStatus(severity, statusCode);
    this.securityAudit
      ?.recordEvent({
        requestId: `kyc-${Date.now()}`,
        eventType,
        severity,
        clientIp: "server",
        method: "POST",
        path,
        statusCode: resolvedStatus,
        userId,
        details: {
          maskedDocument: maskDocument(documentNumber),
          ...details,
        },
      })
      .catch(() => {});
  }

  /** Returns the current verification state for the UI. */
  async getStatus(userId: string): Promise<IdentityVerificationStatus> {
    const user = await this.userModel.findById(userId).lean();
    if (!user) {
      throw new BadRequestException("Usuario no encontrado");
    }

    const personal = user.profile?.["datos-personales"] ?? {};
    const rawType =
      typeof personal.tipoDocumento === "string" ? personal.tipoDocumento : "";
    const rawNumber =
      typeof personal.numeroDocumento === "string"
        ? personal.numeroDocumento
        : "";
    const verifikType = mapDocumentType(rawType);

    const record = user.identityVerification ?? null;

    return {
      identityVerified: user.identityVerified ?? false,
      identityCertifiedFields: getCertifiedOptionalPersonalFields(
        record,
        personal,
      ),
      verifiedAt: user.identityVerifiedAt
        ? user.identityVerifiedAt.toISOString()
        : null,
      document: {
        type: rawType,
        number: rawNumber,
        verifikType,
        requiresExpeditionDate: verifikType
          ? REQUIRES_EXPEDITION_DATE[verifikType]
          : false,
      },
      verification: record
        ? {
            documentType: record.documentType,
            documentNumber: record.documentNumber,
            fullName: record.fullName,
            dateOfBirth: record.dateOfBirth,
            gender: record.gender,
            documentStatus: record.documentStatus,
            verifiedAt: record.verifiedAt.toISOString(),
          }
        : null,
    };
  }

  private handleAlreadyVerifiedUser(
    user: UserDocument,
    userId: string,
    documentNumber: string,
    verifikType: string,
  ): IdentityVerifyResult {
    if (user.identityVerification?.documentNumber === documentNumber) {
      return {
        verified: true,
        message: "Tu identidad ya se encuentra verificada.",
        checks: null,
        autoFilledFields: [],
        identityCertifiedFields: getCertifiedOptionalPersonalFields(
          user.identityVerification,
          user.profile?.["datos-personales"],
        ),
        officialData: {
          fullName: user.identityVerification.fullName,
          dateOfBirth: user.identityVerification.dateOfBirth,
          gender: user.identityVerification.gender,
          documentStatus: user.identityVerification.documentStatus,
          documentType: user.identityVerification.documentType,
          documentNumber: user.identityVerification.documentNumber,
        },
        profile: user.profile,
        completedSections: user.completedSections,
        profileCompleted: user.profileCompleted,
      };
    }
    this.recordKycAudit(
      "IDENTITY_VERIFICATION_REVERIFY_BLOCKED",
      AuditSeverity.WARN,
      userId,
      documentNumber,
      { verifikType },
    );
    throw new ConflictException(
      "Tu cuenta ya cuenta con una identidad verificada para otro documento. Contacta a soporte para cualquier corrección.",
    );
  }

  private async executeThrottledIdentityLookup(
    userId: string,
    verifikType: Parameters<typeof callVerifikService>[1],
    documentNumber: string,
    verifikExpeditionDate: string | null,
  ) {
    await this.throttle.enforce(userId);
    await this.throttle.acquireInFlight(userId);

    let lookup: Awaited<ReturnType<typeof callVerifikService>>;
    let shouldCountAttempt = false;
    try {
      lookup = await callVerifikService(
        this.verifikService,
        verifikType,
        documentNumber,
        verifikExpeditionDate,
      );
      shouldCountAttempt =
        lookup.ok ||
        lookup.reason === "not_found" ||
        lookup.reason === "invalid_input";
    } finally {
      if (shouldCountAttempt) {
        await this.throttle.record(userId);
      }
      await this.throttle.releaseInFlight(userId);
    }

    if (!lookup.ok) {
      if (lookup.reason !== "not_found" && lookup.reason !== "invalid_input") {
        this.recordKycAudit(
          "IDENTITY_VERIFICATION_UPSTREAM_ERROR",
          AuditSeverity.ERROR,
          userId,
          documentNumber,
          {
            verifikType,
            reason: lookup.reason,
            upstreamStatus: lookup.upstreamStatus ?? null,
            upstreamCode: lookup.upstreamCode ?? null,
          },
          "/api/profile/identity/verify",
          503,
        );
      }
      handleLookupFailure(lookup, userId, documentNumber, this.logger);
    }

    return lookup.record;
  }

  /** Runs the KYC verification for the document provided or stored in user's profile. */
  async verifyIdentity(
    userId: string,
    dto?: VerifyIdentityDto | string,
  ): Promise<IdentityVerifyResult> {
    if (!this.verifikService.isConfigured()) {
      throw new ServiceUnavailableException(
        "La verificación de identidad no está disponible en este momento.",
      );
    }

    const user = await this.userModel.findById(userId);
    if (!user) {
      throw new BadRequestException("Usuario no encontrado");
    }

    const personal = user.profile?.["datos-personales"] ?? {};
    const declaredPersonal = mergeDeclaredPersonalForKyc(personal, dto);
    const { verifikType, documentNumber, verifikExpeditionDate } =
      extractAndValidateDocument(declaredPersonal, dto);

    if (!isAutoVerifiableDocumentType(verifikType)) {
      throw new BadRequestException(
        `El tipo de documento '${verifikType}' no es admitido para verificación automática de identidad.`,
      );
    }

    if (user.identityVerified) {
      return this.handleAlreadyVerifiedUser(
        user,
        userId,
        documentNumber,
        verifikType,
      );
    }

    if (
      !asString(declaredPersonal.primerNombre) ||
      !asString(declaredPersonal.primerApellido)
    ) {
      throw new BadRequestException(
        "Debes registrar tu primer nombre y primer apellido en Datos Personales antes de verificar tu identidad.",
      );
    }

    const duplicateVerifiedUser = await this.userModel
      .findOne({
        _id: { $ne: user._id },
        identityVerified: true,
        "identityVerification.documentNumber": documentNumber,
      })
      .lean();

    if (duplicateVerifiedUser) {
      this.logger.warn(
        `Duplicate document verification attempted for doc ${maskDocument(documentNumber)} by user ${userId}`,
      );
      this.recordKycAudit(
        "IDENTITY_VERIFICATION_DUPLICATE_BLOCKED",
        AuditSeverity.WARN,
        userId,
        documentNumber,
        { verifikType },
      );
      throw new BadRequestException(
        "Este número de documento ya se encuentra registrado y verificado por otro usuario.",
      );
    }

    const record = await this.executeThrottledIdentityLookup(
      userId,
      verifikType,
      documentNumber,
      verifikExpeditionDate,
    );
    const checks = evaluateChecks(declaredPersonal, verifikType, record);

    const failed = collectFailures(checks, record, verifikType);
    if (failed.length > 0) {
      this.logger.warn(
        `Identity mismatch for user ${userId} doc ${maskDocument(documentNumber)}: ${failed.join(", ")}`,
      );
      this.recordKycAudit(
        "IDENTITY_VERIFICATION_MISMATCH",
        AuditSeverity.WARN,
        userId,
        documentNumber,
        { verifikType, failed },
      );
      return {
        verified: false,
        message: buildFailureMessage(failed),
        checks: null,
        autoFilledFields: [],
        officialData: null,
      };
    }

    const profile = user.profile ?? {};
    const {
      updated: updatedPersonal,
      filled: autoFilledFields,
      parsedNames,
    } = applyOfficialPersonalData(
      declaredPersonal,
      record,
      verifikType,
      documentNumber,
    );
    profile["datos-personales"] = updatedPersonal;

    const driverLicenseData = await queryAndApplyDriverLicense(
      this.verifikService,
      verifikType,
      documentNumber,
      parsedNames.primerApellido || undefined,
      profile,
      this.logger,
    );

    user.profile = profile;
    user.identityVerified = true;
    user.identityVerifiedAt = new Date();
    user.identityVerification = {
      documentType: verifikType,
      documentNumber: documentNumber,
      fullName:
        record.fullName ??
        [
          parsedNames.primerNombre,
          parsedNames.segundoNombre,
          parsedNames.primerApellido,
          parsedNames.segundoApellido,
        ]
          .filter(Boolean)
          .join(" "),
      firstName: [parsedNames.primerNombre, parsedNames.segundoNombre]
        .filter(Boolean)
        .join(" "),
      lastName: [parsedNames.primerApellido, parsedNames.segundoApellido]
        .filter(Boolean)
        .join(" "),
      dateOfBirth: record.dateOfBirth ? toIsoDate(record.dateOfBirth) : null,
      gender: record.gender,
      documentStatus: record.status,
      expirationDate: record.expirationDate,
      verifikId: record.verifikId,
      verifiedAt: user.identityVerifiedAt,
    };

    updateProfileCompletion(user);

    user.markModified("profile");
    try {
      await user.save();
    } catch (err: unknown) {
      const mongoCode = (err as { code?: number })?.code;
      if (mongoCode === 11000) {
        this.recordKycAudit(
          "IDENTITY_VERIFICATION_DUPLICATE_BLOCKED",
          AuditSeverity.WARN,
          userId,
          documentNumber,
          { verifikType, raceConditionCaught: true },
        );
        throw new BadRequestException(
          "Este número de documento ya se encuentra registrado y verificado por otro usuario.",
        );
      }
      throw err;
    }

    if (user.betterAuthId) {
      await this.kvCache
        .delete(`user:ba:${user.betterAuthId}`, true)
        .catch(() => {});
    }
    this.birdContactService?.syncUser(user).catch(() => {});
    this.recordKycAudit(
      "IDENTITY_VERIFICATION_SUCCESS",
      AuditSeverity.INFO,
      userId,
      documentNumber,
      { verifikType },
    );

    this.logger.log(
      `Identity verified for user ${userId} doc ${maskDocument(documentNumber)} (${verifikType})`,
    );

    const identityCertifiedFields = getCertifiedOptionalPersonalFields(
      user.identityVerification,
      updatedPersonal,
    );

    return {
      verified: true,
      message: buildIdentitySuccessMessage(
        updatedPersonal,
        identityCertifiedFields,
      ),
      checks,
      autoFilledFields,
      identityCertifiedFields,
      officialData: {
        fullName: user.identityVerification.fullName,
        firstName: user.identityVerification.firstName,
        lastName: user.identityVerification.lastName,
        dateOfBirth: user.identityVerification.dateOfBirth,
        gender: record.gender,
        documentStatus: record.status,
        documentType: mapVerifikTypeToLabel(verifikType),
        documentNumber,
        driverLicense: driverLicenseData,
      },
      profile: user.profile,
      completedSections: user.completedSections,
      profileCompleted: user.profileCompleted,
    };
  }

  /**
   * Queries and persists the authenticated member's own driver license from official RUNT
   * using strictly the member's verified identity document from `Datos Personales`
   * (NEVER a motorcycle owner's or client-supplied document).
   */
  async verifyDriverLicense(
    userId: string,
  ): Promise<DriverLicenseVerifyResult> {
    if (!this.verifikService.isConfigured()) {
      throw new ServiceUnavailableException(
        "La consulta de licencia de conducción en el RUNT no está disponible en este momento.",
      );
    }

    const user = await this.userModel.findById(userId);
    if (!user) {
      throw new BadRequestException("Usuario no encontrado.");
    }

    if (!user.identityVerified || !user.identityVerification?.documentNumber) {
      throw new BadRequestException(
        "Debes verificar primero tu documento de identidad en Datos Personales para consultar tu licencia de conducción en el RUNT.",
      );
    }

    const docType = normalizeRuntDocumentType(
      user.identityVerification.documentType,
    );
    const docNumber = normalizeRuntDocumentNumber(
      docType,
      user.identityVerification.documentNumber,
    );
    const personal = user.profile?.["datos-personales"] ?? {};
    const rawProfileSurname =
      typeof personal.primerApellido === "string"
        ? personal.primerApellido.trim()
        : "";
    const rawKycSurname = (user.identityVerification.lastName ?? "")
      .trim()
      .split(/\s+/)[0];
    const primerApellido =
      (rawProfileSurname.length >= 2 ? rawProfileSurname : rawKycSurname) ||
      undefined;

    const throttleKey = `license:${userId}`;
    await this.licenseThrottle.enforce(throttleKey);
    await this.licenseThrottle.acquireInFlight(throttleKey);

    let lic: VerifikDriverLicenseRecord;
    let shouldCountLicenseAttempt = false;
    try {
      lic = await this.verifikService.getDriverLicense(
        docType,
        docNumber,
        primerApellido,
      );
      shouldCountLicenseAttempt = lic.status !== "DESCONOCIDO";
    } finally {
      if (shouldCountLicenseAttempt) {
        await this.licenseThrottle.record(throttleKey);
      }
      await this.licenseThrottle.releaseInFlight(throttleKey);
    }

    if (lic.status === "DESCONOCIDO") {
      throw new ServiceUnavailableException(
        "La consulta de licencia de conducción en el RUNT no está disponible en este momento. Intenta de nuevo en unos minutos.",
      );
    }

    const profile = user.profile ?? {};
    const applied = applyDriverLicenseRecordToProfile(lic, docNumber, profile);
    user.profile = profile;
    updateProfileCompletion(user);
    user.markModified("profile");
    await user.save();

    if (user.betterAuthId) {
      await this.kvCache
        .delete(`user:ba:${user.betterAuthId}`, true)
        .catch(() => {});
    }

    const found = lic.status !== "NO_REGISTRA";
    this.recordKycAudit(
      found
        ? "DRIVER_LICENSE_VERIFICATION_SUCCESS"
        : "DRIVER_LICENSE_NOT_REGISTERED",
      AuditSeverity.INFO,
      userId,
      docNumber,
      { docType, status: lic.status, category: applied?.category ?? null },
      "/api/profile/driver-license/verify",
    );

    const message = found
      ? `Licencia de conducción verificada en el RUNT (${applied?.category || "Registrada"} • Estado: ${lic.status}). Los datos oficiales quedan protegidos.`
      : "No se encontró licencia de conducción registrada en el RUNT para tu documento de identidad.";

    return {
      ok: true,
      found,
      verified: found,
      status: lic.status,
      message,
      license: applied,
      profile: user.profile,
      completedSections: user.completedSections,
      profileCompleted: user.profileCompleted,
    };
  }
}
