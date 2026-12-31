import {
  Injectable,
  Logger,
  BadRequestException,
  ServiceUnavailableException,
  Optional,
} from "@nestjs/common";
import { BirdContactService } from "../bird/bird-contact.service";
import { InjectModel } from "@nestjs/mongoose";
import { Model } from "mongoose";
import { User, UserDocument } from "../users/schemas/user.schema";
import { VerifikService } from "../verifik/verifik.service";
import { maskDocument } from "../common/utils/log-redact.util";
import {
  SecurityAuditService,
  AuditSeverity,
} from "../common/audit/security-audit.service";
import { asString } from "./identity-verification-matcher";
import type {
  DriverLicenseVerifyResult,
  IdentityVerificationStatus,
  IdentityVerifyResult,
} from "./identity-verification.types";
import {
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
import { VerifyIdentityDto } from "./dto/verify-identity.dto";
import {
  executeVerifyDriverLicense,
  fetchIdentityVerificationStatus,
} from "./identity-verification-license.helpers";
import {
  buildAlreadyVerifiedResult,
  persistVerifiedIdentityRecord,
} from "./identity-verification-verify.helpers";

export type {
  CheckOutcome,
  DriverLicenseSummary,
  DriverLicenseVerifyResult,
  IdentityCheckResult,
  IdentityVerificationStatus,
  IdentityVerifyResult,
} from "./identity-verification.types";
export { mapDocumentType } from "./identity-verification-matcher";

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

  private readonly recordKycAudit = (
    eventType: string,
    severity: AuditSeverity,
    userId: string,
    documentNumber: string,
    details?: Record<string, unknown>,
    path = "/api/profile/identity/verify",
    statusCode?: number,
  ): void => {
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
  };

  /** Returns the current verification state for the UI. */
  async getStatus(userId: string): Promise<IdentityVerificationStatus> {
    return fetchIdentityVerificationStatus(this.userModel, userId);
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
      return buildAlreadyVerifiedResult({
        user,
        userId,
        documentNumber,
        verifikType,
        recordKycAudit: this.recordKycAudit,
      });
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

    return persistVerifiedIdentityRecord({
      user,
      userId,
      declaredPersonal,
      record,
      verifikType,
      documentNumber,
      checks,
      verifikService: this.verifikService,
      kvCache: this.kvCache,
      birdContactService: this.birdContactService,
      recordKycAudit: this.recordKycAudit,
      logger: this.logger,
    });
  }

  /**
   * Queries and persists the authenticated member's own driver license from official RUNT
   * using strictly the member's verified identity document from `Datos Personales`
   * (NEVER a motorcycle owner's or client-supplied document).
   */
  async verifyDriverLicense(
    userId: string,
  ): Promise<DriverLicenseVerifyResult> {
    return executeVerifyDriverLicense({
      userModel: this.userModel,
      verifikService: this.verifikService,
      kvCache: this.kvCache,
      licenseThrottle: this.licenseThrottle,
      recordKycAudit: this.recordKycAudit,
      userId,
    });
  }
}
