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

    const mapped = branches.map((b) => ({
      id: String(b._id),
      code: b.code,
      slug: b.slug,
      name: b.name,
      type: b.type,
      isDefault: Boolean(b.isDefault),
      isOnlineFulfillmentEnabled: Boolean(b.isOnlineFulfillmentEnabled),
      allowsPickup: Boolean(b.allowsPickup),
      allowsPosSales: Boolean(b.allowsPosSales),
      address: b.address ?? null,
      city: b.city ?? null,
      department: b.department ?? null,
      postalCode: b.postalCode ?? null,
      phone: b.phone ?? null,
      schedule: b.schedule ?? null,
      coordinates: b.coordinates ?? null,
    }));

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

    const created = await this.branchModel.create({
      code,
      slug,
      name: dto.name.trim(),
      type: dto.type ?? BranchType.STORE,
      status: effectiveStatus,
      isDefault: shouldBeDefault,
      isOnlineFulfillmentEnabled: dto.isOnlineFulfillmentEnabled ?? true,
      allowsPickup: dto.allowsPickup ?? true,
      allowsPosSales: dto.allowsPosSales ?? true,
      address: dto.address?.trim() || null,
      city: dto.city?.trim() || null,
      department: dto.department?.trim() || null,
      postalCode: dto.postalCode?.replace(/\D/g, "") || null,
      countryCode: (dto.countryCode || "CO").toUpperCase(),
      addressReference: dto.addressReference?.trim() || null,
      contactName: dto.contactName?.trim() || null,
      skydropxAddressTemplateId: dto.skydropxAddressTemplateId?.trim() || null,
      phone: dto.phone?.trim() || null,
      email: dto.email?.trim() || null,
      schedule: dto.schedule?.trim() || null,
      coordinates: dto.coordinates ?? null,
      alegraWarehouseId,
      alegraWarehouseName,
      alegraSellerId: dto.alegraSellerId?.trim() || null,
      alegraBankAccountId: dto.alegraBankAccountId?.trim() || null,
      alegraNumberTemplateId: dto.alegraNumberTemplateId?.trim() || null,
      lastSyncedAt: alegraWarehouseId ? new Date() : null,
      managerUserId: dto.managerUserId?.trim() || null,
      managerName: dto.managerName?.trim() || null,
    });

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

    const nextStatus = dto.status ?? existing.status;
    if (existing.isDefault) {
      if (dto.status === BranchStatus.INACTIVE) {
        throw new BadRequestException(
          "No puedes desactivar la sucursal principal. Designa otra sucursal activa como principal primero.",
        );
      }
      if (dto.isDefault === false) {
        throw new BadRequestException(
          "No puedes quitar el rol de sucursal principal directamente. Marca otra sucursal activa como principal.",
        );
      }
    }
    if (dto.isDefault === true && nextStatus !== BranchStatus.ACTIVE) {
      throw new BadRequestException(
        "Solo una sucursal en estado ACTIVE puede ser marcada como principal.",
      );
    }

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

  private buildNewBranchFromWarehouse(
    wh: {
      id: string;
      name: string;
      address?: string | null;
      status?: string;
      isDefault?: boolean;
    },
    whId: string,
    state: {
      usedCodes: Set<string>;
      usedSlugs: Set<string>;
      hasDefault: boolean;
    },
  ): Record<string, unknown> {
    const baseSlug = slugifyBranchName(wh.name || `bodega-${whId}`);
    const baseCode = baseSlug.replaceAll("-", "_").toUpperCase().slice(0, 24);
    const uniqueCode = state.usedCodes.has(baseCode)
      ? `${baseCode.slice(0, 18)}_${whId}`
      : baseCode;
    const uniqueSlug = state.usedSlugs.has(baseSlug)
      ? `${baseSlug}-${whId}`
      : baseSlug;
    state.usedCodes.add(uniqueCode);
    state.usedSlugs.add(uniqueSlug);

    const isInitialBootstrapDefault = !state.hasDefault;
    const isDefault = isInitialBootstrapDefault;
    if (isDefault) state.hasDefault = true;

    return {
      code: uniqueCode,
      slug: uniqueSlug,
      name: wh.name || `Bodega ${whId}`,
      type: isInitialBootstrapDefault ? BranchType.STORE : BranchType.WAREHOUSE,
      status:
        wh.status === "inactive" ? BranchStatus.INACTIVE : BranchStatus.ACTIVE,
      isDefault,
      // Fail-closed: newly discovered secondary Alegra warehouses require explicit admin opt-in
      // before being exposed for public online fulfillment or store pickup.
      isOnlineFulfillmentEnabled: isInitialBootstrapDefault,
      allowsPickup: isInitialBootstrapDefault,
      allowsPosSales: true,
      address: wh.address ?? null,
      alegraWarehouseId: whId,
      alegraWarehouseName: wh.name,
      lastSyncedAt: new Date(),
    };
  }

  private indexExistingBranches(existingBranches: BranchDocument[]) {
    const byAlegraId = new Map<string, BranchDocument>();
    const state = {
      usedCodes: new Set<string>(),
      usedSlugs: new Set<string>(),
      hasDefault: false,
    };

    for (const branch of existingBranches) {
      if (branch.alegraWarehouseId) {
        byAlegraId.set(String(branch.alegraWarehouseId), branch);
      }
      if (branch.code) state.usedCodes.add(branch.code);
      if (branch.slug) state.usedSlugs.add(branch.slug);
      if (branch.isDefault) state.hasDefault = true;
    }

    return { byAlegraId, state };
  }

  private planWarehouseBranchChanges(
    alegraWarehouses: Array<{
      id: string;
      name: string;
      address?: string | null;
      status?: string;
      isDefault?: boolean;
    }>,
    byAlegraId: Map<string, BranchDocument>,
    state: {
      usedCodes: Set<string>;
      usedSlugs: Set<string>;
      hasDefault: boolean;
    },
  ) {
    const toUpdate: Array<{
      whId: string;
      name: string;
      branch: BranchDocument;
    }> = [];
    const toCreate: Array<{
      whId: string;
      name: string;
      payload: Record<string, unknown>;
    }> = [];

    for (const wh of alegraWarehouses) {
      if (!wh?.id) continue;
      const whId = String(wh.id);
      const existing = byAlegraId.get(whId);
      if (existing) {
        existing.alegraWarehouseName = wh.name;
        if (!existing.address && wh.address) existing.address = wh.address;
        existing.lastSyncedAt = new Date();
        toUpdate.push({ whId, name: wh.name, branch: existing });
      } else {
        toCreate.push({
          whId,
          name: wh.name,
          payload: this.buildNewBranchFromWarehouse(wh, whId, state),
        });
      }
    }

    return { toUpdate, toCreate };
  }

  async syncWarehousesFromAlegra(actorId = ""): Promise<{
    synced: number;
    created: number;
    updated: number;
    warehouses: Array<{ id: string; name: string; branchId: string }>;
  }> {
    if (!this.alegraService.isAlegraEnabled()) {
      return { synced: 0, created: 0, updated: 0, warehouses: [] };
    }
    const [alegraWarehouses, existingBranches] = await Promise.all([
      this.alegraService.listWarehouses(),
      this.branchModel.find(),
    ]);

    const { byAlegraId, state } = this.indexExistingBranches(existingBranches);
    const { toUpdate, toCreate } = this.planWarehouseBranchChanges(
      alegraWarehouses,
      byAlegraId,
      state,
    );

    const [updatedSummaries, createdSummaries] = await Promise.all([
      Promise.all(
        toUpdate.map(async (item) => {
          await item.branch.save();
          return {
            id: item.whId,
            name: item.name,
            branchId: String(item.branch._id),
          };
        }),
      ),
      Promise.all(
        toCreate.map(async (item) => {
          const newBranch = await this.branchModel.create(item.payload);
          return {
            id: item.whId,
            name: item.name,
            branchId: String(newBranch._id),
          };
        }),
      ),
    ]);

    const summary = [...updatedSummaries, ...createdSummaries];
    if (actorId) {
      this.emitBranchAudit(
        "BRANCHES_SYNCED_FROM_ALEGRA",
        actorId,
        "/api/admin/branches/sync-alegra",
        {
          synced: summary.length,
          created: createdSummaries.length,
          updated: updatedSummaries.length,
        },
      );
    }
    await invalidateBranchesCache(this.kvCache);
    return {
      synced: summary.length,
      created: createdSummaries.length,
      updated: updatedSummaries.length,
      warehouses: summary,
    };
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
