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

export async function rollbackStock(
  productModel: Model<ProductDocument>,
  items: { productSlug: string; quantity: number }[],
): Promise<void> {
  await Promise.all(
    items.map((item) =>
      productModel.updateOne(
        { slug: item.productSlug },
        { $inc: { stock: item.quantity } },
      ),
    ),
  );
}

export async function processOrderItems(
  productModel: Model<ProductDocument>,
  items: { productSlug: string; quantity: number }[],
  isMember: boolean,
) {
  // HIGH-03: Deduplicate and cap per-slug quantities before reserving stock.
  const aggregatedItems = aggregateOrderItems(items);

  const reservations = await Promise.all(
    aggregatedItems.map(async (item) => {
      const product = await productModel.findOneAndUpdate(
        {
          slug: item.productSlug,
          status: ProductStatus.PUBLISHED,
          stock: { $gte: item.quantity },
        },
        { $inc: { stock: -item.quantity } },
        { new: true },
      );
      return { item, product };
    }),
  );

  const failed = reservations.find((r) => !r.product);
  if (failed) {
    const successfulReservations = reservations.flatMap((r) =>
      r.product
        ? [{ productSlug: r.item.productSlug, quantity: r.item.quantity }]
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
  }> = [];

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

      orderItems.push({
        productSlug: product.slug,
        productName: product.name,
        unitPrice: pricing.unitPrice,
        quantity: item.quantity,
        subtotal: pricing.subtotal,
      });
    }

    if (!Number.isFinite(total) || total < 0) {
      throw new BadRequestException("Total de pedido inválido");
    }
  } catch (err) {
    await rollbackStock(productModel, aggregatedItems);
    throw err;
  }

  return { total, publicTotal, memberDiscount, orderItems };
}

export async function restoreOrderStock(
  productModel: Model<ProductDocument>,
  order: OrderDocument,
  logger: Logger,
  orderNumber: string,
): Promise<void> {
  await Promise.all(
    order.items.map(async (item) => {
      const restoreResult = await productModel.updateOne(
        { slug: item.productSlug },
        { $inc: { stock: item.quantity } },
      );
      if (restoreResult.modifiedCount === 0) {
        logger.error(
          `Stock restore failed for ${item.productSlug} (qty ${item.quantity}) on cancelled order ${orderNumber} — manual reconciliation needed`,
        );
      }
    }),
  );
}
