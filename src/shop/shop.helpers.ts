import { randomInt } from "node:crypto";
import { BadRequestException, NotFoundException, Logger } from "@nestjs/common";
import { Model } from "mongoose";
import { ProductDocument, ProductStatus } from "./schemas/product.schema";
import { OrderDocument } from "./schemas/order.schema";

const MAX_QTY_PER_PRODUCT = 20;

export function isShopMember(membershipLevel: string | null): boolean {
  if (!membershipLevel) return false;
  const lvl = membershipLevel.toLowerCase().trim();
  return lvl !== "none" && lvl !== "friend" && lvl.length > 0;
}

export function generateOrderNumber(): string {
  const ts = Date.now().toString(36).toUpperCase();
  const rand = randomInt(0x1000, 0xffff).toString(16).toUpperCase();
  return `ORD-${ts}-${rand}`;
}

export function calculateItemPricing(
  publicPrice: number,
  quantity: number,
  memberDiscountPercent: number,
  isMember: boolean,
) {
  if (!Number.isFinite(publicPrice) || publicPrice < 0) {
    throw new BadRequestException("Precio de producto inválido");
  }
  const safeDiscountPercent = Number.isFinite(memberDiscountPercent)
    ? Math.min(100, Math.max(0, memberDiscountPercent))
    : 0;
  const discountRate = isMember ? safeDiscountPercent / 100 : 0;
  const unitPrice = Math.max(0, Math.round(publicPrice * (1 - discountRate)));
  const subtotal = unitPrice * quantity;
  const publicSubtotal = publicPrice * quantity;
  const itemDiscount = Math.max(0, publicSubtotal - subtotal);

  return {
    unitPrice,
    subtotal,
    publicSubtotal,
    itemDiscount,
  };
}

export function aggregateOrderItems(
  items: { productSlug: string; quantity: number }[],
): { productSlug: string; quantity: number }[] {
  const bySlug = new Map<string, number>();
  for (const item of items) {
    const slug = item.productSlug?.trim();
    if (!slug) {
      throw new BadRequestException("Identificador de producto inválido");
    }
    if (!Number.isInteger(item.quantity) || item.quantity < 1) {
      throw new BadRequestException("Cantidad de producto inválida");
    }
    const nextQty = (bySlug.get(slug) ?? 0) + item.quantity;
    if (nextQty > MAX_QTY_PER_PRODUCT) {
      throw new BadRequestException(
        `Cantidad máxima de ${MAX_QTY_PER_PRODUCT} unidades por producto`,
      );
    }
    bySlug.set(slug, nextQty);
  }
  return Array.from(bySlug.entries()).map(([productSlug, quantity]) => ({
    productSlug,
    quantity,
  }));
}

export interface SelectedOrderBranchContext {
  branchId: string;
  branchCode: string;
  branchName: string;
  alegraWarehouseId: string | null;
}

export interface OrderItemReservationRecord {
  productSlug: string;
  quantity: number;
  branchId?: string | null;
}

export async function rollbackStock(
  productModel: Model<ProductDocument>,
  items: OrderItemReservationRecord[],
): Promise<void> {
  await Promise.all(
    items.map(async (item) => {
      if (item.branchId) {
        const res = await productModel.updateOne(
          {
            slug: item.productSlug,
            branchStocks: {
              $elemMatch: {
                branchId: item.branchId,
                reserved: { $gte: item.quantity },
              },
            },
          },
          {
            $inc: {
              stock: item.quantity,
              "branchStocks.$.reserved": -item.quantity,
              "branchStocks.$.available": item.quantity,
              __v: 1,
            },
          },
        );
        if (res.modifiedCount > 0) return;
      }
      await productModel.updateOne(
        { slug: item.productSlug },
        { $inc: { stock: item.quantity, __v: 1 } },
      );
    }),
  );
}

export async function processOrderItems(
  productModel: Model<ProductDocument>,
  items: { productSlug: string; quantity: number }[],
  isMember: boolean,
  branch?: SelectedOrderBranchContext | null,
) {
  // HIGH-03: Deduplicate and cap per-slug quantities before reserving stock.
  const aggregatedItems = aggregateOrderItems(items);

  const reservations = await Promise.all(
    aggregatedItems.map(async (item) => {
      if (branch?.branchId) {
        const branchReserved = await productModel.findOneAndUpdate(
          {
            slug: item.productSlug,
            status: ProductStatus.PUBLISHED,
            stock: { $gte: item.quantity },
            branchStocks: {
              $elemMatch: {
                branchId: branch.branchId,
                available: { $gte: item.quantity },
              },
            },
          },
          {
            $inc: {
              stock: -item.quantity,
              "branchStocks.$.reserved": item.quantity,
              "branchStocks.$.available": -item.quantity,
              __v: 1,
            },
          },
          { returnDocument: "after" },
        );
        if (branchReserved) {
          return { item, product: branchReserved, branchReserved: true };
        }
        // Fallback only if product does not yet have branchStocks initialized
        const legacyProduct = await productModel.findOneAndUpdate(
          {
            slug: item.productSlug,
            status: ProductStatus.PUBLISHED,
            stock: { $gte: item.quantity },
            $or: [
              { branchStocks: { $exists: false } },
              { branchStocks: { $size: 0 } },
            ],
          },
          { $inc: { stock: -item.quantity, __v: 1 } },
          { returnDocument: "after" },
        );
        return { item, product: legacyProduct, branchReserved: false };
      }

      const product = await productModel.findOneAndUpdate(
        {
          slug: item.productSlug,
          status: ProductStatus.PUBLISHED,
          stock: { $gte: item.quantity },
        },
        { $inc: { stock: -item.quantity, __v: 1 } },
        { returnDocument: "after" },
      );
      return { item, product, branchReserved: false };
    }),
  );

  const failed = reservations.find((r) => !r.product);
  if (failed) {
    const successfulReservations = reservations.flatMap((r) =>
      r.product
        ? [
            {
              productSlug: r.item.productSlug,
              quantity: r.item.quantity,
              branchId: r.branchReserved ? (branch?.branchId ?? null) : null,
            },
          ]
        : [],
    );
    await rollbackStock(productModel, successfulReservations);
    throw new NotFoundException(
      `Producto no encontrado o stock insuficiente: ${failed.item.productSlug}`,
    );
  }

  let total = 0;
  let publicTotal = 0;
  let memberDiscount = 0;
  const orderItems: Array<{
    productSlug: string;
    productName: string;
    unitPrice: number;
    quantity: number;
    subtotal: number;
    sku?: string | null;
    alegraItemId?: string | null;
    branchId?: string | null;
    alegraWarehouseId?: string | null;
  }> = [];

  const stockSnapshots = new Map<
    string,
    { previousStock: number; newStock: number }
  >();

  try {
    for (const { item, product } of reservations) {
      if (!product) continue;
      const pricing = calculateItemPricing(
        product.publicPrice,
        item.quantity,
        product.memberDiscountPercent ?? 15,
        isMember,
      );

      total += pricing.subtotal;
      publicTotal += pricing.publicSubtotal;
      memberDiscount += pricing.itemDiscount;

      const branchEntry = branch?.branchId
        ? product.branchStocks?.find((bs) => bs.branchId === branch.branchId)
        : undefined;
      const newStock = branchEntry ? branchEntry.available : product.stock;
      stockSnapshots.set(product.slug, {
        previousStock: newStock + item.quantity,
        newStock,
      });

      orderItems.push({
        productSlug: product.slug,
        productName: product.name,
        unitPrice: pricing.unitPrice,
        quantity: item.quantity,
        subtotal: pricing.subtotal,
        sku: product.sku ?? product.slug,
        alegraItemId: product.alegraItemId ?? null,
        branchId: branch?.branchId ?? null,
        alegraWarehouseId: branch?.alegraWarehouseId ?? null,
      });
    }

    if (!Number.isFinite(total) || total < 0) {
      throw new BadRequestException("Total de pedido inválido");
    }
  } catch (err) {
    await rollbackStock(
      productModel,
      reservations.map((r) => ({
        productSlug: r.item.productSlug,
        quantity: r.item.quantity,
        branchId: r.branchReserved ? (branch?.branchId ?? null) : null,
      })),
    );
    throw err;
  }

  return { total, publicTotal, memberDiscount, orderItems, stockSnapshots };
}

async function tryRestoreBranchItemStock(
  productModel: Model<ProductDocument>,
  item: OrderDocument["items"][number],
  targetBranchId: string,
  wasPaid: boolean,
  snapshots: Map<string, { previousStock: number; newStock: number }>,
): Promise<boolean> {
  const branchFilter: Record<string, unknown> = wasPaid
    ? {
        slug: item.productSlug,
        "branchStocks.branchId": targetBranchId,
      }
    : {
        slug: item.productSlug,
        branchStocks: {
          $elemMatch: {
            branchId: targetBranchId,
            reserved: { $gte: item.quantity },
          },
        },
      };
  const branchUpdate: Record<string, unknown> = wasPaid
    ? {
        $inc: {
          stock: item.quantity,
          "branchStocks.$.stock": item.quantity,
          "branchStocks.$.available": item.quantity,
          __v: 1,
        },
      }
    : {
        $inc: {
          stock: item.quantity,
          "branchStocks.$.reserved": -item.quantity,
          "branchStocks.$.available": item.quantity,
          __v: 1,
        },
      };
  const updated = await productModel
    .findOneAndUpdate(branchFilter, branchUpdate, { returnDocument: "after" })
    .lean();
  if (updated) {
    const entry = updated.branchStocks?.find(
      (b) => b.branchId === targetBranchId,
    );
    const newStock = entry ? entry.available : updated.stock;
    snapshots.set(item.productSlug, {
      previousStock: Math.max(0, newStock - item.quantity),
      newStock,
    });
    return true;
  }
  // If unpaid reservation was already reset by reconciliation, avoid double-restoring
  // branch stock or driving `reserved` negative.
  if (!wasPaid) {
    const hasBranchEntry = await productModel.exists({
      slug: item.productSlug,
      "branchStocks.branchId": targetBranchId,
    });
    return Boolean(hasBranchEntry);
  }
  return false;
}

interface RestoreOrderItemContext {
  productModel: Model<ProductDocument>;
  orderBranchId: string | null | undefined;
  wasPaid: boolean;
  orderNumber: string;
  logger: Logger;
  snapshots: Map<string, { previousStock: number; newStock: number }>;
}

async function restoreSingleOrderItemStock(
  item: OrderDocument["items"][number],
  ctx: RestoreOrderItemContext,
): Promise<void> {
  const {
    productModel,
    orderBranchId,
    wasPaid,
    orderNumber,
    logger,
    snapshots,
  } = ctx;
  const targetBranchId = item.branchId ?? orderBranchId ?? null;
  if (targetBranchId) {
    const handled = await tryRestoreBranchItemStock(
      productModel,
      item,
      targetBranchId,
      wasPaid,
      snapshots,
    );
    if (handled) {
      return;
    }
  }

  const restoreResult = await productModel
    .findOneAndUpdate(
      { slug: item.productSlug },
      { $inc: { stock: item.quantity, __v: 1 } },
      { returnDocument: "after" },
    )
    .lean();
  if (!restoreResult) {
    logger.error(
      `Stock restore failed for ${item.productSlug} (qty ${item.quantity}) on cancelled order ${orderNumber} — manual reconciliation needed`,
    );
    return;
  }
  snapshots.set(item.productSlug, {
    previousStock: Math.max(0, restoreResult.stock - item.quantity),
    newStock: restoreResult.stock,
  });
}

export async function restoreOrderStock(
  productModel: Model<ProductDocument>,
  order: OrderDocument,
  logger: Logger,
  orderNumber: string,
  wasPaid = false,
): Promise<Map<string, { previousStock: number; newStock: number }>> {
  const snapshots = new Map<
    string,
    { previousStock: number; newStock: number }
  >();
  const shouldRestorePhysicalStock =
    wasPaid && Boolean(order.alegraStockDeducted);
  const ctx: RestoreOrderItemContext = {
    productModel,
    orderBranchId: order.branchId,
    wasPaid: shouldRestorePhysicalStock,
    orderNumber,
    logger,
    snapshots,
  };
  await Promise.all(
    order.items.map((item) => restoreSingleOrderItemStock(item, ctx)),
  );
  return snapshots;
}
