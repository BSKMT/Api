import { randomInt } from "node:crypto";
import { BadRequestException, NotFoundException } from "@nestjs/common";
import { Model } from "mongoose";
import { ProductDocument, ProductStatus } from "./schemas/product.schema";
import { rollbackStock } from "./shop-stock-restore.helpers";

export {
  rollbackStock,
  restoreOrderStock,
  type OrderItemReservationRecord,
} from "./shop-stock-restore.helpers";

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
  let requiresShipping = false;
  let allFreeShipping = reservations.length > 0;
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
      if (product.requiresShipping !== false) {
        requiresShipping = true;
      }
      if (!product.freeShipping) {
        allFreeShipping = false;
      }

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

  return {
    total,
    publicTotal,
    memberDiscount,
    orderItems,
    stockSnapshots,
    requiresShipping,
    allFreeShipping,
  };
}
