import { BadRequestException } from "@nestjs/common";
import { Model } from "mongoose";
import { InventorySyncService } from "../../inventory/inventory-sync.service";
import { InventoryBranchesService } from "../../inventory/inventory-branches.service";
import { normalizeBranchStockEntry } from "../../inventory/inventory-stock.helpers";
import { Product, ProductStatus } from "../../shop/schemas/product.schema";
import { Order } from "../../shop/schemas/order.schema";
import { UserDocument } from "../../users/schemas/user.schema";
import { CreateProductDto } from "../dto/create-product.dto";
import { UpdateProductDto } from "../dto/update-product.dto";

export async function buildInitialProductDocument(
  dto: CreateProductDto,
  branchesService?: InventoryBranchesService,
): Promise<Record<string, unknown>> {
  const collectionName = dto.collectionName ?? dto.collection ?? "General";
  const isNewProduct = dto.isNewProduct ?? dto.isNew ?? false;
  const initialStock = dto.stock ?? 0;

  let initialBranchStocks: unknown[] = [];
  if (branchesService) {
    const defBranch = await branchesService
      .getDefaultBranch()
      .catch(() => null);
    if (defBranch) {
      initialBranchStocks = [
        normalizeBranchStockEntry(
          defBranch,
          initialStock,
          0,
          dto.lowStockThreshold ?? 3,
        ),
      ];
    }
  }

  const createPayload: Record<string, unknown> = { ...dto };
  delete createPayload.syncToAlegra;

  return {
    ...createPayload,
    collectionName,
    isNewProduct,
    sku: dto.sku?.trim() || dto.slug.slice(0, 45),
    barcode: dto.barcode?.trim() || null,
    unitCost: dto.unitCost ?? 0,
    lowStockThreshold: dto.lowStockThreshold ?? 3,
    status: dto.status ?? ProductStatus.DRAFT,
    stock: initialStock,
    branchStocks: initialBranchStocks,
    memberDiscountPercent: dto.memberDiscountPercent ?? 15,
    featured: dto.featured ?? true,
  };
}

export function buildProductUpdateFields(
  existing: Product,
  dto: UpdateProductDto,
): Record<string, unknown> {
  const updateFields: Record<string, unknown> = { ...dto };
  delete updateFields._id;
  delete updateFields.slug;
  delete updateFields.syncToAlegra;

  // Prevent bypassing multi-branch inventory kardex / Alegra sync via raw catalog PUT.
  const hasBranchStocks =
    Array.isArray(existing.branchStocks) && existing.branchStocks.length > 0;
  if (hasBranchStocks && dto.stock !== undefined) {
    if (dto.stock !== existing.stock) {
      throw new BadRequestException(
        "Este producto usa inventario multisede. Modifica el stock desde el módulo de Inventario (Ajustes/Traslados) para preservar el kardex y Alegra POS.",
      );
    }
    delete updateFields.stock;
  }
  if (
    dto.alegraItemId !== undefined &&
    dto.alegraItemId !== existing.alegraItemId
  ) {
    throw new BadRequestException(
      "Usa el módulo de Inventario (Vincular con Alegra) para cambiar el ítem de Alegra asociado.",
    );
  }
  delete updateFields.alegraItemId;

  if (dto.collectionName !== undefined || dto.collection !== undefined) {
    updateFields.collectionName = dto.collectionName ?? dto.collection;
    delete updateFields.collection;
  }
  if (dto.isNewProduct !== undefined || dto.isNew !== undefined) {
    updateFields.isNewProduct = dto.isNewProduct ?? dto.isNew;
    delete updateFields.isNew;
  }
  return updateFields;
}

export async function maybeSyncProductToAlegra(
  slug: string,
  syncToAlegra: boolean | undefined,
  inventorySyncService?: InventorySyncService,
): Promise<void> {
  if (syncToAlegra === false || !inventorySyncService) {
    return;
  }
  const cfg = await inventorySyncService.getSyncConfig().catch(() => null);
  if (cfg?.syncEnabled && cfg.autoSyncProductsToAlegra) {
    await inventorySyncService.syncProductToAlegra(slug).catch(() => {});
  }
}

export async function enrichAdminOrdersWithUsers<T extends Order>(
  rawItems: T[],
  userModel: Model<UserDocument>,
) {
  const userIds = Array.from(
    new Set(
      rawItems
        .map((o) => o.userId)
        .filter((id): id is string => typeof id === "string" && id.length > 0),
    ),
  );
  const users =
    userIds.length > 0
      ? await userModel
          .find({ _id: { $in: userIds } })
          .select("email profile.datos-personales")
          .lean()
      : [];
  const userMap = new Map(users.map((u) => [String(u._id), u]));

  return rawItems.map((order) => {
    const user = userMap.get(String(order.userId));
    const personal = user?.profile?.["datos-personales"];
    const fullName = [personal?.primerNombre, personal?.primerApellido]
      .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
      .join(" ")
      .trim();

    return {
      ...order,
      totalAmount: order.total,
      userEmail: user?.email ?? undefined,
      userName: fullName || undefined,
    };
  });
}
