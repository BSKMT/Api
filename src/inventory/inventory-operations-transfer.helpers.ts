import {
  BadGatewayException,
  BadRequestException,
  NotFoundException,
} from "@nestjs/common";
import { Model } from "mongoose";
import { BranchDocument, BranchStatus } from "./schemas/branch.schema";
import {
  InventoryEntityType,
  InventoryMovementType,
  InventoryReferenceType,
} from "./schemas/inventory-movement.schema";
import { ProductDocument } from "../shop/schemas/product.schema";
import { AlegraService } from "../alegra/alegra.service";
import { KvCacheService } from "../kv/kv-cache.service";
import { getBogotaIsoDate } from "../alegra/alegra-inventory.helpers";
import { TransferStockDto } from "./dto/inventory.dto";
import {
  invalidateAllShopCaches,
  normalizeBranchStockEntry,
} from "./inventory-stock.helpers";
import { computeNextOnlineStock } from "./inventory-operations-product-adjust.helpers";
import type {
  EmitOperationAuditFn,
  GetOnlineBranchIdsFn,
  RecordMovementFn,
  StockTransferResult,
} from "./inventory-operations.types";

async function syncTransferWithAlegra(
  alegraService: AlegraService,
  dto: TransferStockDto,
  product: ProductDocument,
  originBranch: BranchDocument,
  destBranch: BranchDocument,
): Promise<{
  alegraSynced: boolean;
  alegraTransferId: string | null;
  alegraError: string | null;
}> {
  if (
    dto.syncToAlegra === false ||
    !product.alegraItemId ||
    !originBranch.alegraWarehouseId ||
    !destBranch.alegraWarehouseId ||
    !alegraService.isAlegraEnabled()
  ) {
    return {
      alegraSynced: false,
      alegraTransferId: null,
      alegraError: null,
    };
  }

  const transferRes = await alegraService.createWarehouseTransfer({
    date: getBogotaIsoDate(),
    origin: { id: originBranch.alegraWarehouseId },
    destination: { id: destBranch.alegraWarehouseId },
    observations:
      dto.observations?.trim() ||
      `Traslado BSKMT ${originBranch.code} -> ${destBranch.code}`,
    items: [{ id: product.alegraItemId, quantity: dto.quantity }],
  });
  if (transferRes.transfer?.id) {
    return {
      alegraSynced: true,
      alegraTransferId: String(transferRes.transfer.id),
      alegraError: null,
    };
  }
  return {
    alegraSynced: false,
    alegraTransferId: null,
    alegraError: transferRes.error,
  };
}

function applyTransferBranchStocks(
  product: ProductDocument,
  originBranch: BranchDocument,
  destBranch: BranchDocument,
  quantity: number,
) {
  const branchStocks = Array.isArray(product.branchStocks)
    ? [...product.branchStocks]
    : [];
  const originIdStr = String(originBranch._id);
  const destIdStr = String(destBranch._id);

  const originIdx = branchStocks.findIndex((b) => b.branchId === originIdStr);
  const originEntry = originIdx >= 0 ? branchStocks[originIdx] : null;
  const originPhysical = originEntry?.stock ?? 0;
  const originReserved = originEntry?.reserved ?? 0;
  const originAvailable = Math.max(0, originPhysical - originReserved);

  if (originAvailable < quantity) {
    throw new BadRequestException(
      `Stock disponible insuficiente en ${originBranch.name}: disponible ${originAvailable}, solicitado ${quantity}.`,
    );
  }

  const nextOriginPhysical = originPhysical - quantity;
  branchStocks[originIdx] = normalizeBranchStockEntry(
    originBranch,
    nextOriginPhysical,
    originReserved,
    originEntry?.minStock ?? product.lowStockThreshold ?? 3,
  );

  const destIdx = branchStocks.findIndex((b) => b.branchId === destIdStr);
  const destEntry = destIdx >= 0 ? branchStocks[destIdx] : null;
  const destPrevPhysical = destEntry?.stock ?? 0;
  const nextDestPhysical = destPrevPhysical + quantity;
  const normalizedDest = normalizeBranchStockEntry(
    destBranch,
    nextDestPhysical,
    destEntry?.reserved ?? 0,
    destEntry?.minStock ?? product.lowStockThreshold ?? 3,
  );
  if (destIdx >= 0) {
    branchStocks[destIdx] = normalizedDest;
  } else {
    branchStocks.push(normalizedDest);
  }

  return {
    branchStocks,
    originIdStr,
    destIdStr,
    originPhysical,
    nextOriginPhysical,
    destPrevPhysical,
    nextDestPhysical,
  };
}

export async function executeTransferStock(params: {
  branchModel: Model<BranchDocument>;
  productModel: Model<ProductDocument>;
  alegraService: AlegraService;
  kvCache: KvCacheService;
  getOnlineBranchIds: GetOnlineBranchIdsFn;
  emitOperationAudit: EmitOperationAuditFn;
  recordMovement: RecordMovementFn;
  dto: TransferStockDto;
  actorId: string;
  actorName: string;
}): Promise<StockTransferResult> {
  const {
    branchModel,
    productModel,
    alegraService,
    kvCache,
    getOnlineBranchIds,
    emitOperationAudit,
    recordMovement,
    dto,
    actorId,
    actorName,
  } = params;

  if (dto.originBranchId === dto.destinationBranchId) {
    throw new BadRequestException(
      "La sucursal de origen y destino deben ser diferentes.",
    );
  }

  const [product, originBranch, destBranch] = await Promise.all([
    productModel.findOne({ slug: dto.productSlug }),
    branchModel.findById(dto.originBranchId).lean(),
    branchModel.findById(dto.destinationBranchId).lean(),
  ]);

  if (!product) throw new NotFoundException("Producto no encontrado");
  if (!originBranch) {
    throw new NotFoundException("Sucursal de origen no encontrada");
  }
  if (!destBranch) {
    throw new NotFoundException("Sucursal de destino no encontrada");
  }
  if (
    originBranch.status !== BranchStatus.ACTIVE ||
    destBranch.status !== BranchStatus.ACTIVE
  ) {
    throw new BadRequestException(
      "Solo se permiten traslados entre sucursales activas.",
    );
  }

  const transferState = applyTransferBranchStocks(
    product,
    originBranch,
    destBranch,
    dto.quantity,
  );

  const { alegraSynced, alegraTransferId, alegraError } =
    await syncTransferWithAlegra(
      alegraService,
      dto,
      product,
      originBranch,
      destBranch,
    );

  if (
    dto.syncToAlegra !== false &&
    product.alegraItemId &&
    originBranch.alegraWarehouseId &&
    destBranch.alegraWarehouseId &&
    alegraService.isAlegraEnabled() &&
    !alegraSynced
  ) {
    throw new BadGatewayException(
      `No se pudo registrar el traslado en Alegra POS (${alegraError ?? "ALEGRA_ERROR"}). El inventario local se mantuvo intacto.`,
    );
  }

  product.branchStocks = transferState.branchStocks;
  product.stock = await computeNextOnlineStock(
    getOnlineBranchIds,
    transferState.branchStocks,
    0,
  );
  if (alegraSynced) {
    product.alegraLastSyncedAt = new Date();
    product.alegraLastSyncError = null;
  }
  await product.save();

  emitOperationAudit(
    "INVENTORY_STOCK_TRANSFERRED",
    actorId,
    "/api/admin/inventory/transfers",
    {
      productSlug: product.slug,
      originBranchId: transferState.originIdStr,
      destinationBranchId: transferState.destIdStr,
      quantity: dto.quantity,
      alegraSynced,
    },
  );

  const refId = alegraTransferId ?? `TRF-${Date.now()}`;
  const referenceType = alegraSynced
    ? InventoryReferenceType.ALEGRA_TRANSFER
    : InventoryReferenceType.ADMIN_MANUAL;

  await Promise.all([
    recordMovement({
      entityType: InventoryEntityType.PRODUCT,
      entitySlug: product.slug,
      entityName: product.name,
      sku: product.sku ?? product.slug,
      branchId: transferState.originIdStr,
      branchCode: originBranch.code,
      branchName: originBranch.name,
      alegraItemId: product.alegraItemId ?? null,
      alegraWarehouseId: originBranch.alegraWarehouseId ?? null,
      movementType: InventoryMovementType.TRANSFER_OUT,
      quantityDelta: -dto.quantity,
      previousStock: transferState.originPhysical,
      newStock: transferState.nextOriginPhysical,
      referenceType,
      referenceId: refId,
      alegraSynced,
      alegraDocumentId: alegraTransferId,
      notes: dto.observations?.trim() || `Traslado hacia ${destBranch.name}`,
      actorId,
      actorName,
    }),
    recordMovement({
      entityType: InventoryEntityType.PRODUCT,
      entitySlug: product.slug,
      entityName: product.name,
      sku: product.sku ?? product.slug,
      branchId: transferState.destIdStr,
      branchCode: destBranch.code,
      branchName: destBranch.name,
      alegraItemId: product.alegraItemId ?? null,
      alegraWarehouseId: destBranch.alegraWarehouseId ?? null,
      movementType: InventoryMovementType.TRANSFER_IN,
      quantityDelta: dto.quantity,
      previousStock: transferState.destPrevPhysical,
      newStock: transferState.nextDestPhysical,
      referenceType,
      referenceId: refId,
      alegraSynced,
      alegraDocumentId: alegraTransferId,
      notes: dto.observations?.trim() || `Traslado desde ${originBranch.name}`,
      actorId,
      actorName,
    }),
  ]);

  await invalidateAllShopCaches(kvCache, product.slug);

  return {
    productSlug: product.slug,
    originBranchName: originBranch.name,
    destinationBranchName: destBranch.name,
    quantity: dto.quantity,
    alegraSynced,
    alegraTransferId,
    alegraError,
  };
}
