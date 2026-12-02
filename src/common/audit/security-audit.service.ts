import { Injectable, Logger, Optional } from "@nestjs/common";
import { InjectModel } from "@nestjs/mongoose";
import { Model } from "mongoose";
import { createHmac } from "node:crypto";
import { ConfigService } from "@nestjs/config";
import {
  SecurityAuditLog,
  SecurityAuditLogDocument,
  AuditSeverity,
} from "./schemas/security-audit-log.schema";
import type { EnvironmentConfig } from "../../config/config.interface";
import { BirdSmsService } from "../../bird/bird-sms.service";
import { sanitizeForLog } from "../utils/log-redact.util";

export { AuditSeverity };

export interface RecordAuditEventParams {
  requestId: string;
  eventType: string;
  severity: AuditSeverity;
  clientIp: string;
  method: string;
  path: string;
  statusCode: number;
  userId?: string | null;
  userAgent?: string | null;
  details?: Record<string, unknown>;
}

/**
 * Servicio de Auditoría de Seguridad Inmutable y Notificación de Incidentes.
 * Satisface NIST CSF 2.0 RS.AN-03, RS.AN-06, RS.AN-07 y RS.CO-02.
 */
@Injectable()
export class SecurityAuditService {
  private readonly logger = new Logger(SecurityAuditService.name);
  private readonly hmacKey: Buffer;
  private readonly alertPhone?: string;
  private readonly smsCooldownByEvent = new Map<string, number>();
  private globalSmsWindowStart = 0;
  private globalSmsCount = 0;
  private static readonly SMS_COOLDOWN_MS = 60_000;
  private static readonly GLOBAL_SMS_MAX_PER_WINDOW = 5;

  constructor(
    @InjectModel(SecurityAuditLog.name)
    private readonly auditModel: Model<SecurityAuditLogDocument>,
    private readonly configService: ConfigService<EnvironmentConfig>,
    @Optional()
    private readonly birdSmsService?: BirdSmsService,
  ) {
    const configuredSecret =
      this.configService.get<string>("BETTER_AUTH_SECRET", { infer: true }) ||
      process.env.BETTER_AUTH_SECRET;
    if (!configuredSecret && process.env.NODE_ENV === "production") {
      throw new Error(
        "BETTER_AUTH_SECRET is required in production for SecurityAuditService",
      );
    }
    const baseSecret = configuredSecret || `dev-test-audit-${process.pid}`;
    // Domain-separated HMAC key derived specifically for immutable audit signatures
    this.hmacKey = createHmac("sha256", baseSecret)
      .update("bskmt:security-audit:hmac-v2")
      .digest();
    this.alertPhone =
      this.configService.get<string>("SECDEVOPS_ALERT_PHONE", {
        infer: true,
      }) ??
      this.configService.get<string>("SECURITY_ALERT_PHONE", {
        infer: true,
      }) ??
      process.env.SECDEVOPS_ALERT_PHONE ??
      process.env.SECURITY_ALERT_PHONE;
  }

  private generateSignature(
    data: {
      requestId: string;
      eventType: string;
      severity: AuditSeverity;
      clientIp: string;
      method: string;
      path: string;
      statusCode: number;
      userId: string | null;
      userAgent: string | null;
      details: Record<string, unknown>;
    },
    timestamp: Date,
  ): string {
    const payload = JSON.stringify({
      requestId: data.requestId,
      eventType: data.eventType,
      severity: data.severity,
      timestamp: timestamp.toISOString(),
      clientIp: data.clientIp,
      method: data.method,
      path: data.path,
      statusCode: data.statusCode,
      userId: data.userId,
      userAgent: data.userAgent,
      details: data.details,
    });

    return createHmac("sha256", this.hmacKey).update(payload).digest("hex");
  }

  private dispatchCriticalAlertSms(
    params: RecordAuditEventParams,
    phone: string,
  ): void {
    const now = Date.now();
    if (
      now - this.globalSmsWindowStart >=
      SecurityAuditService.SMS_COOLDOWN_MS
    ) {
      this.globalSmsWindowStart = now;
      this.globalSmsCount = 0;
    }
    if (this.globalSmsCount >= SecurityAuditService.GLOBAL_SMS_MAX_PER_WINDOW) {
      return;
    }

    const safeEventType = sanitizeForLog(params.eventType);
    const lastSent = this.smsCooldownByEvent.get(safeEventType) ?? 0;
    if (now - lastSent < SecurityAuditService.SMS_COOLDOWN_MS) {
      return;
    }
    if (this.smsCooldownByEvent.size >= 256) {
      this.smsCooldownByEvent.clear();
    }
    this.smsCooldownByEvent.set(safeEventType, now);
    this.globalSmsCount++;

    const safePath = sanitizeForLog(params.path);
    const safeMethod = sanitizeForLog(params.method);
    const safeRequestId = sanitizeForLog(params.requestId);
    const alertMessage = `INCIDENTE CRITICO: ${safeEventType} en ${safePath} [${safeMethod}]. ReqId: ${safeRequestId}`;
    this.birdSmsService
      ?.sendNotificationSms({
        to: phone,
        title: "ALERTA CRITICA BSKMT",
        message: alertMessage,
      })
      .then((success) => {
        if (!success) {
          this.logger.warn(
            `No se pudo despachar SMS de alerta crítica para req ${safeRequestId}`,
          );
        }
      })
      .catch((err: unknown) => {
        this.logger.error(
          `Error despachando SMS de alerta crítica: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      });
  }

  async recordEvent(
    params: RecordAuditEventParams,
  ): Promise<SecurityAuditLogDocument | null> {
    const timestamp = new Date();
    const normalized = {
      requestId: sanitizeForLog(params.requestId || "unknown"),
      eventType: sanitizeForLog(params.eventType || "UNKNOWN_EVENT"),
      severity: params.severity,
      clientIp: sanitizeForLog(params.clientIp || "unknown"),
      method: sanitizeForLog(params.method || "UNKNOWN"),
      path: sanitizeForLog((params.path || "unknown").split("?")[0]),
      statusCode: params.statusCode,
      userId: params.userId ?? null,
      userAgent: params.userAgent ? sanitizeForLog(params.userAgent) : null,
      details: params.details ?? {},
    };
    const signature = this.generateSignature(normalized, timestamp);

    try {
      const record = await this.auditModel.create({
        ...normalized,
        timestamp,
        signature,
      });

      if (normalized.severity === AuditSeverity.CRITICAL) {
        this.logger.error(
          JSON.stringify({
            alert: "CRITICAL_SECURITY_INCIDENT_RECORDED",
            requestId: normalized.requestId,
            eventType: normalized.eventType,
            path: normalized.path,
            clientIp: normalized.clientIp,
          }),
        );

        // NIST CSF 2.0 RS.CO-02: Despacho automatizado de SMS ante incidentes críticos
        if (this.birdSmsService && this.alertPhone) {
          this.dispatchCriticalAlertSms(normalized, this.alertPhone);
        }
      }

      return record;
    } catch (err: unknown) {
      this.logger.error(
        `Error al persistir registro de auditoría de seguridad: ${err instanceof Error ? err.message : String(err)}`,
      );
      return null;
    }
  }
}
