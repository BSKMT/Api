import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { InjectModel } from "@nestjs/mongoose";
import { Model, Types } from "mongoose";
import type { EnvironmentConfig } from "../config/config.interface";
import { UsersService } from "../users/users.service";
import {
  GarageMotorcycle,
  GarageMotorcycleDocument,
} from "../garage/schemas/garage-motorcycle.schema";
import { NotificationsService } from "../notifications/notifications.service";
import { KvCacheService } from "../kv/kv-cache.service";
import { SecurityAuditService } from "../common/audit/security-audit.service";
import { SuraQuote, SuraQuoteDocument } from "./schemas/sura-quote.schema";
import {
  SuraPolicyIssuance,
  SuraPolicyIssuanceDocument,
} from "./schemas/sura-policy-issuance.schema";
import {
  SuraConfigService,
  type SuraAuditContext,
} from "./sura-config.service";
import { SuraHttpClient } from "./sura-http.client";
import { sanitizeIssuanceForMember } from "./sura-issuance-payload.helper";
import {
  executeCreateIssuance,
  type SuraIssuanceCreateDeps,
} from "./sura-issuance-create.helper";
import {
  executePollIssuanceStatus,
  executeRefreshForMember,
  executeSweepPendingIssuances,
  type SuraIssuancePollingDeps,
} from "./sura-issuance-polling.helper";
import type { SuraIssuancePollResult } from "./sura-issuance-transitions.helper";
import {
  executeAddInternalNote,
  executeAssignGestor,
  executeGetAdminMetrics,
  executeListOpsIssuances,
} from "./sura-issuance-ops.helper";
import type { CreateSuraIssuanceDto } from "./dto/create-sura-issuance.dto";

const MAX_LIST_LIMIT = 100;

@Injectable()
export class SuraIssuanceService {
  private readonly logger = new Logger(SuraIssuanceService.name);

  constructor(
    @InjectModel(SuraQuote.name)
    private readonly quoteModel: Model<SuraQuoteDocument>,
    @InjectModel(SuraPolicyIssuance.name)
    private readonly issuanceModel: Model<SuraPolicyIssuanceDocument>,
    @InjectModel(GarageMotorcycle.name)
    private readonly motoModel: Model<GarageMotorcycleDocument>,
    private readonly usersService: UsersService,
    private readonly suraConfigService: SuraConfigService,
    private readonly suraHttpClient: SuraHttpClient,
    private readonly notificationsService: NotificationsService,
    private readonly kvCache: KvCacheService,
    private readonly configService: ConfigService<EnvironmentConfig>,
    private readonly securityAudit: SecurityAuditService,
  ) {}

  private getCreateDeps(): SuraIssuanceCreateDeps {
    return {
      quoteModel: this.quoteModel,
      issuanceModel: this.issuanceModel,
      usersService: this.usersService,
      suraConfigService: this.suraConfigService,
      suraHttpClient: this.suraHttpClient,
      notificationsService: this.notificationsService,
      configService: this.configService,
      securityAudit: this.securityAudit,
      logger: this.logger,
    };
  }

  private getPollingDeps(): SuraIssuancePollingDeps {
    return {
      issuanceModel: this.issuanceModel,
      motoModel: this.motoModel,
      suraConfigService: this.suraConfigService,
      notificationsService: this.notificationsService,
      securityAudit: this.securityAudit,
      suraHttpClient: this.suraHttpClient,
      kvCache: this.kvCache,
      logger: this.logger,
    };
  }

  createIssuance(
    userId: string,
    dto: CreateSuraIssuanceDto,
    auditCtx: SuraAuditContext,
  ): Promise<Record<string, unknown>> {
    return executeCreateIssuance(this.getCreateDeps(), userId, dto, auditCtx);
  }

  pollIssuanceStatus(issuanceId: string): Promise<SuraIssuancePollResult> {
    return executePollIssuanceStatus(this.getPollingDeps(), issuanceId);
  }

  refreshForMember(
    userId: string,
    issuanceId: string,
  ): Promise<Record<string, unknown>> {
    return executeRefreshForMember(this.getPollingDeps(), userId, issuanceId);
  }

  async listMemberIssuances(
    userId: string,
    limit = 20,
  ): Promise<Record<string, unknown>[]> {
    const safeLimit = Math.min(Math.max(1, limit), MAX_LIST_LIMIT);
    const items = await this.issuanceModel
      .find({ userId })
      .sort({ createdAt: -1 })
      .limit(safeLimit);
    return items.map((doc) => sanitizeIssuanceForMember(doc));
  }

  async getMemberIssuanceById(
    userId: string,
    issuanceId: string,
  ): Promise<Record<string, unknown>> {
    if (!Types.ObjectId.isValid(issuanceId)) {
      throw new BadRequestException("Identificador de expedición inválido.");
    }
    const item = await this.issuanceModel.findOne({ _id: issuanceId, userId });
    if (!item) {
      throw new NotFoundException("Expedición SURA no encontrada.");
    }
    return sanitizeIssuanceForMember(item);
  }

  sweepPendingIssuances(): Promise<{
    scanned: number;
    updated: number;
    errors: number;
  }> {
    return executeSweepPendingIssuances(this.getPollingDeps());
  }

  listOpsIssuances(filters: {
    status?: string;
    modality?: string;
    limit?: number;
  }): Promise<Record<string, unknown>[]> {
    return executeListOpsIssuances(this.issuanceModel, filters);
  }

  addInternalNote(
    issuanceId: string,
    authorId: string,
    authorName: string,
    note: string,
  ): Promise<Record<string, unknown>> {
    return executeAddInternalNote(
      this.issuanceModel,
      issuanceId,
      authorId,
      authorName,
      note,
    );
  }

  assignGestor(
    issuanceId: string,
    gestorUserId: string | null,
  ): Promise<Record<string, unknown>> {
    return executeAssignGestor(this.issuanceModel, issuanceId, gestorUserId);
  }

  getAdminMetrics(): Promise<Record<string, unknown>> {
    return executeGetAdminMetrics(this.quoteModel, this.issuanceModel);
  }
}
