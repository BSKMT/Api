import { randomUUID } from "node:crypto";
import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from "@nestjs/common";
import { InjectModel } from "@nestjs/mongoose";
import { Model } from "mongoose";
import {
  Branch,
  BranchDocument,
  BranchStatus,
  BranchType,
} from "./schemas/branch.schema";
import { CreateBranchDto, UpdateBranchDto } from "./dto/inventory.dto";
import { AlegraService } from "../alegra/alegra.service";
import { KvCacheService } from "../kv/kv-cache.service";
import {
  invalidateBranchesCache,
  slugifyBranchName,
} from "./inventory-stock.helpers";
import { sanitizeForLog } from "../common/utils/log-redact.util";
import {
  AuditSeverity,
  SecurityAuditService,
} from "../common/audit/security-audit.service";
import {
  assertBranchUpdateInvariants,
  buildCreateBranchPayload,
  executeSyncWarehousesFromAlegra,
  mapPublicBranch,
} from "./inventory-branches-sync.helpers";

@Injectable()
export class InventoryBranchesService {
  private readonly logger = new Logger(InventoryBranchesService.name);

  constructor(
    @InjectModel(Branch.name)
    private readonly branchModel: Model<BranchDocument>,
    private readonly alegraService: AlegraService,
    private readonly kvCache: KvCacheService,
    @Optional() private readonly securityAudit?: SecurityAuditService,
  ) {}

  private emitBranchAudit(
    eventType: string,
    actorId: string,
    path: string,
    details: Record<string, unknown>,
  ): void {
    void this.securityAudit?.recordEvent({
      requestId: randomUUID(),
      eventType,
      severity: AuditSeverity.INFO,
      clientIp: "inventory-branches",
      method: "POST",
      path,
      statusCode: 200,
      userId: actorId || null,
      details,
    });
  }

  async listBranches(includeInactive = true): Promise<BranchDocument[]> {
    const filter: Record<string, unknown> = includeInactive
      ? {}
      : { status: BranchStatus.ACTIVE };
    return this.branchModel
      .find(filter)
      .sort({ isDefault: -1, createdAt: 1 })
      .lean();
  }

  async getPublicBranches() {
    const cached = await this.kvCache.get<unknown[]>("branches:public");
    if (cached) return cached;

    const branches = await this.branchModel
      .find({
        status: BranchStatus.ACTIVE,
        type: { $ne: BranchType.WAREHOUSE },
      })
      .select(
        "code slug name type isDefault isOnlineFulfillmentEnabled allowsPickup allowsPosSales address city department postalCode phone schedule coordinates",
      )
      .sort({ isDefault: -1, createdAt: 1 })
      .lean();

    const mapped = branches.map((b) => mapPublicBranch(b));
    await this.kvCache.set("branches:public", mapped, 60);
    return mapped;
  }

  async getBranchById(id: string): Promise<BranchDocument> {
    const branch = await this.branchModel.findById(id).lean();
    if (!branch) {
      throw new NotFoundException("Sucursal no encontrada");
    }
    return branch;
  }

  async getDefaultBranch(): Promise<BranchDocument | null> {
    const defaultBranch = await this.branchModel
      .findOne({ status: BranchStatus.ACTIVE, isDefault: true })
      .lean();
    if (defaultBranch) return defaultBranch;
    return this.branchModel
      .findOne({ status: BranchStatus.ACTIVE })
      .sort({ createdAt: 1 })
      .lean();
  }

  async createBranch(
    dto: CreateBranchDto,
    actorId = "",
  ): Promise<BranchDocument> {
    const code = dto.code.trim().toUpperCase();
    const slug = (
      dto.slug?.trim() || slugifyBranchName(dto.name)
    ).toLowerCase();

    const conflict = await this.branchModel.findOne({
      $or: [{ code }, { slug }],
    });
    if (conflict) {
      throw new ConflictException(
        "Ya existe una sucursal con ese código o slug",
      );
    }

    let alegraWarehouseId = dto.alegraWarehouseId?.trim() || null;
    let alegraWarehouseName: string | null = null;

    if (
      !alegraWarehouseId &&
      dto.createInAlegra !== false &&
      this.alegraService.isAlegraEnabled()
    ) {
      const createdWh = await this.alegraService.createWarehouse({
        name: dto.name.trim(),
        address: dto.address?.trim() || undefined,
        observations: `Sucursal BSKMT (${code})`,
      });
      if (createdWh?.id) {
        alegraWarehouseId = String(createdWh.id);
        alegraWarehouseName = createdWh.name;
      }
    }

    const totalExisting = await this.branchModel.countDocuments();
    const effectiveStatus = dto.status ?? BranchStatus.ACTIVE;
    const shouldBeDefault = dto.isDefault ?? totalExisting === 0;
    if (shouldBeDefault && effectiveStatus !== BranchStatus.ACTIVE) {
      throw new BadRequestException(
        "La sucursal principal debe estar en estado ACTIVE.",
      );
    }

    const created = await this.branchModel.create(
      buildCreateBranchPayload({
        dto,
        code,
        slug,
        effectiveStatus,
        shouldBeDefault,
        alegraWarehouseId,
        alegraWarehouseName,
      }),
    );

    if (shouldBeDefault) {
      await this.branchModel.updateMany(
        { _id: { $ne: created._id } },
        { $set: { isDefault: false } },
      );
    }

    this.logger.log(
      `Branch created: code=${sanitizeForLog(code)} alegraWh=${sanitizeForLog(alegraWarehouseId ?? "none")} actor=${sanitizeForLog(actorId || "system")}`,
    );
    this.emitBranchAudit("BRANCH_CREATED", actorId, "/api/admin/branches", {
      branchId: String(created._id),
      code,
      type: created.type,
      isDefault: shouldBeDefault,
    });
    await invalidateBranchesCache(this.kvCache);
    return created;
  }

  async updateBranch(
    id: string,
    dto: UpdateBranchDto,
    actorId = "",
  ): Promise<BranchDocument> {
    const existing = await this.branchModel.findById(id);
    if (!existing) {
      throw new NotFoundException("Sucursal no encontrada");
    }

    assertBranchUpdateInvariants(existing, dto);

    const patch: Record<string, unknown> = { ...dto };
    delete patch._id;

    if (
      existing.alegraWarehouseId &&
      this.alegraService.isAlegraEnabled() &&
      (dto.name !== undefined || dto.address !== undefined)
    ) {
      const updatedWh = await this.alegraService.updateWarehouse(
        existing.alegraWarehouseId,
        {
          name: dto.name?.trim() || existing.name,
          address: (dto.address ?? existing.address) || undefined,
        },
      );
      if (updatedWh?.name) {
        patch.alegraWarehouseName = updatedWh.name;
        patch.lastSyncedAt = new Date();
      }
    }

    const updated = await this.branchModel.findByIdAndUpdate(
      id,
      { $set: patch },
      { returnDocument: "after" },
    );
    if (!updated) {
      throw new NotFoundException("Sucursal no encontrada");
    }

    if (dto.isDefault === true) {
      await this.branchModel.updateMany(
        { _id: { $ne: updated._id } },
        { $set: { isDefault: false } },
      );
    }

    this.logger.log(
      `Branch updated: id=${sanitizeForLog(id)} actor=${sanitizeForLog(actorId || "system")}`,
    );
    this.emitBranchAudit(
      "BRANCH_UPDATED",
      actorId,
      `/api/admin/branches/${id}`,
      {
        branchId: id,
        code: updated.code,
        status: updated.status,
        isDefault: updated.isDefault,
      },
    );
    await invalidateBranchesCache(this.kvCache);
    return updated;
  }

  async syncWarehousesFromAlegra(actorId = "") {
    return executeSyncWarehousesFromAlegra({
      branchModel: this.branchModel,
      alegraService: this.alegraService,
      kvCache: this.kvCache,
      emitBranchAudit: (eventType, actor, path, details) =>
        this.emitBranchAudit(eventType, actor, path, details),
      actorId,
    });
  }

  async deleteBranch(id: string, actorId = ""): Promise<{ message: string }> {
    const branch = await this.branchModel.findById(id);
    if (!branch) {
      throw new NotFoundException("Sucursal no encontrada");
    }
    if (branch.isDefault) {
      throw new BadRequestException(
        "No puedes eliminar la sucursal principal. Designa otra como principal primero.",
      );
    }
    await this.branchModel.findByIdAndUpdate(id, {
      $set: {
        status: BranchStatus.INACTIVE,
        isOnlineFulfillmentEnabled: false,
        allowsPickup: false,
      },
    });
    this.logger.log(
      `Branch deactivated: id=${sanitizeForLog(id)} code=${sanitizeForLog(branch.code)} actor=${sanitizeForLog(actorId || "system")}`,
    );
    this.emitBranchAudit(
      "BRANCH_DEACTIVATED",
      actorId,
      `/api/admin/branches/${id}`,
      { branchId: id, code: branch.code },
    );
    await invalidateBranchesCache(this.kvCache);
    return { message: "Sucursal desactivada exitosamente" };
  }
}
