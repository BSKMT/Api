import { BadRequestException, Logger } from "@nestjs/common";
import { Model, Types } from "mongoose";
import { BranchDocument, BranchStatus } from "./schemas/branch.schema";
import { InventorySyncConfigDocument } from "./schemas/inventory-sync-config.schema";
import { AlegraService } from "../alegra/alegra.service";
import { InventoryBranchesService } from "./inventory-branches.service";
import { UpdateInventorySyncConfigDto } from "./dto/inventory.dto";
import { sanitizeForLog } from "../common/utils/log-redact.util";

export async function executeGetSyncConfig(
  configModel: Model<InventorySyncConfigDocument>,
): Promise<InventorySyncConfigDocument> {
  if (typeof configModel.findOneAndUpdate === "function") {
    const cfg = await configModel.findOneAndUpdate(
      { key: "global" },
      { $setOnInsert: { key: "global" } },
      { upsert: true, returnDocument: "after" },
    );
    if (cfg) return cfg;
  }
  let cfg = await configModel.findOne({ key: "global" });
  cfg ??= await configModel.create({ key: "global" });
  return cfg;
}

export async function executeUpdateSyncConfig(params: {
  branchModel: Model<BranchDocument>;
  configModel: Model<InventorySyncConfigDocument>;
  logger: Logger;
  getSyncConfig: () => Promise<InventorySyncConfigDocument>;
  emitSyncAudit: (
    eventType: string,
    actorId: string,
    path: string,
    details: Record<string, unknown>,
  ) => void;
  dto: UpdateInventorySyncConfigDto;
  actorId: string;
}): Promise<InventorySyncConfigDocument> {
  const {
    branchModel,
    configModel,
    logger,
    getSyncConfig,
    emitSyncAudit,
    dto,
    actorId,
  } = params;

  if (dto.defaultOnlineBranchId) {
    if (!Types.ObjectId.isValid(dto.defaultOnlineBranchId)) {
      throw new BadRequestException("ID de sucursal predeterminada inválido");
    }
    const branch = await branchModel
      .findOne({
        _id: dto.defaultOnlineBranchId,
        status: BranchStatus.ACTIVE,
      })
      .select("_id")
      .lean();
    if (!branch) {
      throw new BadRequestException(
        "La sucursal predeterminada seleccionada no existe o está inactiva.",
      );
    }
  }
  const cfg = await getSyncConfig();
  const patch: Record<string, unknown> = {
    ...dto,
    updatedBy: actorId || null,
  };
  const updated = await configModel.findOneAndUpdate(
    { _id: cfg._id },
    { $set: patch },
    { returnDocument: "after" },
  );
  logger.log(
    `InventorySyncConfig updated by actor=${sanitizeForLog(actorId || "system")} syncEnabled=${String(updated?.syncEnabled ?? cfg.syncEnabled)} strictLiveCheck=${String(updated?.strictLiveCheckOnCheckout ?? cfg.strictLiveCheckOnCheckout)}`,
  );
  emitSyncAudit(
    "INVENTORY_SYNC_CONFIG_UPDATED",
    actorId,
    "/api/admin/inventory/config",
    {
      changedFields: Object.keys(dto),
      syncEnabled: updated?.syncEnabled ?? cfg.syncEnabled,
      strictLiveCheckOnCheckout:
        updated?.strictLiveCheckOnCheckout ?? cfg.strictLiveCheckOnCheckout,
      strictFailClosedOnAlegraError:
        updated?.strictFailClosedOnAlegraError ??
        cfg.strictFailClosedOnAlegraError,
    },
  );
  return updated ?? cfg;
}

export async function executeGetAlegraDiagnostics(params: {
  configModel: Model<InventorySyncConfigDocument>;
  alegraService: AlegraService;
  branchesService: InventoryBranchesService;
  getSyncConfig: () => Promise<InventorySyncConfigDocument>;
}) {
  const { configModel, alegraService, branchesService, getSyncConfig } = params;
  const [config, branches, warehouses, webhookCheck] = await Promise.all([
    getSyncConfig(),
    branchesService.listBranches(true),
    alegraService.listWarehouses(),
    alegraService.checkWebhooksSupport(),
  ]);

  if (config.webhooksEnabled !== webhookCheck.supported) {
    await configModel
      .updateOne(
        { _id: config._id },
        { $set: { webhooksEnabled: webhookCheck.supported } },
      )
      .catch(() => {});
  }

  return {
    alegraConfigured: alegraService.isAlegraEnabled(),
    webhooksSupportedByPlan: webhookCheck.supported,
    webhooksHttpStatus: webhookCheck.status,
    config,
    branchesCount: branches.length,
    alegraWarehousesCount: warehouses.length,
    alegraWarehouses: warehouses,
  };
}

export async function executeResolveDefaultWarehouseId(params: {
  branchModel: Model<BranchDocument>;
  alegraService: AlegraService;
  branchesService: InventoryBranchesService;
  getSyncConfig: () => Promise<InventorySyncConfigDocument>;
  branchId?: string | null;
}): Promise<{ branch: BranchDocument | null; warehouseId: string | null }> {
  const {
    branchModel,
    alegraService,
    branchesService,
    getSyncConfig,
    branchId,
  } = params;
  if (branchId && Types.ObjectId.isValid(branchId)) {
    const b = await branchModel.findById(branchId).lean();
    if (b) return { branch: b, warehouseId: b.alegraWarehouseId ?? null };
  }
  const defaultBranch = await branchesService.getDefaultBranch();
  if (defaultBranch?.alegraWarehouseId) {
    return {
      branch: defaultBranch,
      warehouseId: defaultBranch.alegraWarehouseId,
    };
  }
  const cfg = await getSyncConfig();
  if (cfg.defaultAlegraWarehouseId) {
    return {
      branch: defaultBranch,
      warehouseId: cfg.defaultAlegraWarehouseId,
    };
  }
  const whs = await alegraService.listWarehouses();
  const defWh = whs.find((w) => w.isDefault) ?? whs[0];
  return {
    branch: defaultBranch,
    warehouseId: defWh?.id ? String(defWh.id) : null,
  };
}
