import { Logger } from "@nestjs/common";
import { Model } from "mongoose";
import { ProductDocument } from "./schemas/product.schema";
import { OrderDocument } from "./schemas/order.schema";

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
