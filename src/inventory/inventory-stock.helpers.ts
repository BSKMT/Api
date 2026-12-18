import type { KvCacheService } from "../kv/kv-cache.service";
import type { BranchStockEntry } from "../shop/schemas/product.schema";
import type { BranchDocument } from "./schemas/branch.schema";
import type { AlegraItem } from "../alegra/alegra.interfaces";

export function slugifyBranchName(input: string): string {
  const slug = input
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-");
  let start = 0;
  while (start < slug.length && slug[start] === "-") {
    start += 1;
  }
  let end = slug.length;
  while (end > start && slug[end - 1] === "-") {
    end -= 1;
  }
  return slug.slice(start, end).slice(0, 80);
}

export function buildAlegraReference(
  entityType: "PRODUCT" | "EVENT" | "COURSE",
  slug: string,
  sku?: string | null,
): string {
  if (entityType === "PRODUCT") {
    const base = (sku?.trim() || slug.trim()).replace(/\s+/g, "-");
    return base.slice(0, 45);
  }
  const prefix = entityType === "EVENT" ? "evt-" : "crs-";
  const clean = slug.trim().replace(/\s+/g, "-");
  return clean.startsWith(prefix)
    ? clean.slice(0, 45)
    : `${prefix}${clean}`.slice(0, 45);
}

const MAX_ALEGRA_QUANTITY = 1_000_000;

export function parseAlegraQuantity(raw: unknown): number {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return Math.min(MAX_ALEGRA_QUANTITY, Math.max(0, Math.floor(raw)));
  }
  if (typeof raw === "string") {
    const parsed = Number.parseFloat(raw);
    if (Number.isFinite(parsed)) {
      return Math.min(MAX_ALEGRA_QUANTITY, Math.max(0, Math.floor(parsed)));
    }
  }
  return 0;
}

export function extractAlegraWarehouseStocks(
  item: AlegraItem | null | undefined,
): { totalAvailable: number; byWarehouse: Map<string, number> } {
  const byWarehouse = new Map<string, number>();
  if (!item?.inventory) {
    return { totalAvailable: 0, byWarehouse };
  }
  const warehouses = Array.isArray(item.inventory.warehouses)
    ? item.inventory.warehouses
    : [];
  let sum = 0;
  for (const w of warehouses) {
    if (!w?.id) continue;
    const qty = parseAlegraQuantity(w.availableQuantity);
    byWarehouse.set(String(w.id), qty);
    sum += qty;
  }
  const totalAvailable =
    warehouses.length > 0
      ? sum
      : parseAlegraQuantity(item.inventory.availableQuantity);
  return { totalAvailable, byWarehouse };
}

export function computeOnlineSellableStock(
  branchStocks: BranchStockEntry[] | undefined,
  onlineBranchIds?: Set<string>,
): number {
  if (!Array.isArray(branchStocks) || branchStocks.length === 0) {
    return 0;
  }
  let total = 0;
  for (const entry of branchStocks) {
    if (onlineBranchIds && !onlineBranchIds.has(entry.branchId)) {
      continue;
    }
    const available = Math.max(
      0,
      Math.floor(entry.stock) - Math.max(0, Math.floor(entry.reserved || 0)),
    );
    total += available;
  }
  return total;
}

export function normalizeBranchStockEntry(
  branch: Pick<BranchDocument, "_id" | "code" | "name" | "alegraWarehouseId">,
  stock: number,
  reserved: number,
  minStock = 2,
): BranchStockEntry {
  const safeStock = Math.max(0, Math.floor(stock));
  const safeReserved = Math.max(0, Math.floor(reserved));
  return {
    branchId: String(branch._id),
    branchCode: branch.code,
    branchName: branch.name,
    alegraWarehouseId: branch.alegraWarehouseId ?? null,
    stock: safeStock,
    reserved: safeReserved,
    available: Math.max(0, safeStock - safeReserved),
    minStock: Math.max(0, Math.floor(minStock)),
    updatedAt: new Date(),
  };
}

export function computeRemainingCapacity(
  maxCapacity: number | null | undefined,
  onlineOccupied: number | null | undefined,
  posSold: number | null | undefined,
): number | null {
  if (maxCapacity == null || maxCapacity <= 0) {
    return null;
  }
  const occupied = Math.max(0, onlineOccupied ?? 0) + Math.max(0, posSold ?? 0);
  return Math.max(0, maxCapacity - occupied);
}

export async function invalidateAllShopCaches(
  kvCache?: KvCacheService,
  slug?: string,
): Promise<void> {
  if (!kvCache) return;
  await Promise.allSettled([
    kvCache.invalidatePrefix("shop:products:"),
    kvCache.invalidatePrefix("shop:upcoming:"),
    ...(slug ? [kvCache.delete(`shop:product:${slug}`)] : []),
  ]);
}

export async function invalidateAllEventCaches(
  kvCache?: KvCacheService,
  slug?: string,
): Promise<void> {
  if (!kvCache) return;
  await Promise.allSettled([
    kvCache.delete("events:stats"),
    kvCache.invalidatePrefix("events:upcoming:"),
    kvCache.invalidatePrefix("events:featured:"),
    ...(slug ? [kvCache.delete(`event:slug:${slug}`)] : []),
  ]);
}

export async function invalidateAllCourseCaches(
  kvCache?: KvCacheService,
  slug?: string,
): Promise<void> {
  if (!kvCache) return;
  await Promise.allSettled([
    kvCache.delete("events:stats"),
    kvCache.invalidatePrefix("courses:available:"),
    ...(slug ? [kvCache.delete(`course:slug:${slug}`)] : []),
  ]);
}

export async function invalidateBranchesCache(
  kvCache?: KvCacheService,
): Promise<void> {
  if (!kvCache) return;
  await kvCache.delete("branches:public").catch(() => {});
}
