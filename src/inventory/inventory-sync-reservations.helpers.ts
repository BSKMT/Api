import { Model } from "mongoose";
import { OrderDocument, OrderStatus } from "../shop/schemas/order.schema";

function addOrderPendingReservations(
  reserved: Map<string, Map<string, number>>,
  order: { branchId?: string | null; items?: OrderDocument["items"] },
  slugFilter?: Set<string>,
): void {
  const orderBranch = order.branchId ? String(order.branchId) : "__default__";
  const items = order.items ?? [];
  for (const item of items) {
    if (slugFilter && !slugFilter.has(item.productSlug)) continue;
    const itemBranch = item.branchId ? String(item.branchId) : orderBranch;
    const slugMap = reserved.get(item.productSlug) ?? new Map<string, number>();
    slugMap.set(itemBranch, (slugMap.get(itemBranch) ?? 0) + item.quantity);
    reserved.set(item.productSlug, slugMap);
  }
}

export async function aggregatePendingOnlineReservations(
  orderModel: Model<OrderDocument>,
  productSlugs?: string | string[],
): Promise<Map<string, Map<string, number>>> {
  // Include PAID orders whose Alegra stock has not yet been deducted so reconciliation
  // never puts already-paid (but uninvoiced) units back on sale.
  const match: Record<string, unknown> = {
    status: { $in: [OrderStatus.PENDING, OrderStatus.PAID] },
    alegraStockDeducted: { $ne: true },
  };
  let slugFilter: Set<string> | undefined;
  if (typeof productSlugs === "string" && productSlugs.trim()) {
    match["items.productSlug"] = productSlugs;
    slugFilter = new Set([productSlugs]);
  } else if (Array.isArray(productSlugs) && productSlugs.length > 0) {
    const unique = Array.from(new Set(productSlugs.filter(Boolean)));
    if (unique.length > 0) {
      match["items.productSlug"] = { $in: unique };
      slugFilter = new Set(unique);
    }
  }

  const query = orderModel.find(match).select("branchId items");
  const pendingOrders = await (typeof query.limit === "function"
    ? query.limit(5000).lean()
    : query.lean());

  // Map<productSlug, Map<branchIdOrDefault, reservedQty>>
  const reserved = new Map<string, Map<string, number>>();
  for (const order of pendingOrders) {
    addOrderPendingReservations(reserved, order, slugFilter);
  }
  return reserved;
}
