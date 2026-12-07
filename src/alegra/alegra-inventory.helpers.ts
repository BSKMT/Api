import { Logger } from "@nestjs/common";
import type {
  AlegraInventoryAdjustmentCreate,
  AlegraInventoryAdjustmentResponse,
  AlegraInvoiceResponse,
  AlegraItem,
  AlegraItemCreate,
  AlegraItemUpdate,
  AlegraWarehouse,
  AlegraWarehouseCreate,
  AlegraWarehouseTransferCreate,
  AlegraWarehouseTransferResponse,
} from "./alegra.interfaces";
import type { AlegraDetailedRequestFn } from "./alegra-http.client";
import { ALEGRA_PAGE_SIZE, isValidAlegraId } from "./alegra.constants";
import { sanitizeForLog } from "../common/utils/log-redact.util";

const MAX_ITEM_PAGES = 20; // Up to 600 items per sync pass (stays well below 150 req/min)
const MAX_INVOICE_PAGES = 5;

export function getBogotaIsoDate(date: Date = new Date()): string {
  return date.toLocaleDateString("sv-SE", { timeZone: "America/Bogota" });
}

export async function executeListWarehouses(
  makeDetailedRequest: AlegraDetailedRequestFn,
  logger: Logger,
): Promise<AlegraWarehouse[]> {
  const res = await makeDetailedRequest<AlegraWarehouse[]>(
    "GET",
    "/warehouses",
  );
  if (!res.ok || !Array.isArray(res.data)) {
    logger.warn(`Failed to list Alegra warehouses (status=${res.status})`);
    return [];
  }
  return res.data;
}

export async function executeCreateWarehouse(
  makeDetailedRequest: AlegraDetailedRequestFn,
  payload: AlegraWarehouseCreate,
  logger: Logger,
): Promise<AlegraWarehouse | null> {
  const res = await makeDetailedRequest<AlegraWarehouse>(
    "POST",
    "/warehouses",
    payload,
  );
  if (!res.ok || !res.data?.id) {
    logger.warn(
      `Failed to create Alegra warehouse "${sanitizeForLog(payload.name)}" (status=${res.status})`,
    );
    return null;
  }
  return res.data;
}

export async function executeUpdateWarehouse(
  makeDetailedRequest: AlegraDetailedRequestFn,
  warehouseId: string,
  payload: Partial<AlegraWarehouseCreate> & { status?: "active" | "inactive" },
  logger: Logger,
): Promise<AlegraWarehouse | null> {
  if (!isValidAlegraId(warehouseId)) return null;
  const res = await makeDetailedRequest<AlegraWarehouse>(
    "PUT",
    `/warehouses/${encodeURIComponent(warehouseId)}`,
    payload,
  );
  if (!res.ok || !res.data?.id) {
    logger.warn(
      `Failed to update Alegra warehouse id=${sanitizeForLog(warehouseId)} (status=${res.status})`,
    );
    return null;
  }
  return res.data;
}

function extractAlegraItemsBatch(
  data: AlegraItem[] | { data?: AlegraItem[]; metadata?: { total?: number } },
): AlegraItem[] {
  if (Array.isArray(data)) {
    return data;
  }
  return Array.isArray(data.data) ? data.data : [];
}

export async function executeListAllItems(
  makeDetailedRequest: AlegraDetailedRequestFn,
  logger: Logger,
  maxPages = MAX_ITEM_PAGES,
): Promise<AlegraItem[]> {
  const all: AlegraItem[] = [];
  for (let page = 0; page < maxPages; page++) {
    const start = page * ALEGRA_PAGE_SIZE;
    const res = await makeDetailedRequest<
      AlegraItem[] | { data?: AlegraItem[]; metadata?: { total?: number } }
    >(
      "GET",
      `/items?start=${start}&limit=${ALEGRA_PAGE_SIZE}&mode=advanced&metadata=true`,
    );
    if (!res.ok || !res.data) {
      logger.warn(
        `Alegra list items stopped at start=${start} (status=${res.status})`,
      );
      break;
    }
    const batch = extractAlegraItemsBatch(res.data);
    all.push(...batch);
    const total =
      !Array.isArray(res.data) && typeof res.data.metadata?.total === "number"
        ? res.data.metadata.total
        : null;
    if (
      batch.length < ALEGRA_PAGE_SIZE ||
      (total !== null && all.length >= total)
    ) {
      break;
    }
  }
  return all;
}

export async function executeGetItemById(
  makeDetailedRequest: AlegraDetailedRequestFn,
  itemId: string,
  logger: Logger,
): Promise<{ ok: boolean; status: number; item: AlegraItem | null }> {
  if (!isValidAlegraId(itemId)) {
    return { ok: false, status: 400, item: null };
  }
  const res = await makeDetailedRequest<AlegraItem>(
    "GET",
    `/items/${encodeURIComponent(itemId)}`,
  );
  if (!res.ok || !res.data?.id) {
    if (res.status !== 404) {
      logger.warn(
        `Failed to fetch Alegra item id=${sanitizeForLog(itemId)} (status=${res.status})`,
      );
    }
    return { ok: false, status: res.status, item: null };
  }
  return { ok: true, status: res.status, item: res.data };
}

export async function executeFindItemByReference(
  makeDetailedRequest: AlegraDetailedRequestFn,
  reference: string,
): Promise<AlegraItem | null> {
  const cleanRef = reference.trim().slice(0, 45);
  if (!cleanRef) return null;
  const res = await makeDetailedRequest<AlegraItem[]>(
    "GET",
    `/items?query=${encodeURIComponent(cleanRef)}&limit=10&mode=advanced`,
  );
  if (!res.ok || !Array.isArray(res.data)) return null;
  const lowerRef = cleanRef.toLowerCase();
  return (
    res.data.find((i) => i.reference?.trim().toLowerCase() === lowerRef) ?? null
  );
}

export async function executeCreateItem(
  makeDetailedRequest: AlegraDetailedRequestFn,
  payload: AlegraItemCreate,
  logger: Logger,
): Promise<{ item: AlegraItem | null; error: string | null }> {
  const res = await makeDetailedRequest<AlegraItem>("POST", "/items", payload);
  if (!res.ok || !res.data?.id) {
    const err = `ALEGRA_ITEM_CREATE_HTTP_${res.status}`;
    logger.warn(
      `Failed to create Alegra item ref=${sanitizeForLog(payload.reference ?? payload.name)} (${err})`,
    );
    return { item: null, error: res.errorText?.slice(0, 300) || err };
  }
  return { item: res.data, error: null };
}

export async function executeUpdateItem(
  makeDetailedRequest: AlegraDetailedRequestFn,
  itemId: string,
  payload: AlegraItemUpdate,
  logger: Logger,
): Promise<{ item: AlegraItem | null; error: string | null }> {
  if (!isValidAlegraId(itemId)) {
    return { item: null, error: "Invalid Alegra item ID" };
  }
  const res = await makeDetailedRequest<AlegraItem>(
    "PUT",
    `/items/${encodeURIComponent(itemId)}`,
    payload,
  );
  if (!res.ok || !res.data?.id) {
    const err = `ALEGRA_ITEM_UPDATE_HTTP_${res.status}`;
    logger.warn(
      `Failed to update Alegra item id=${sanitizeForLog(itemId)} (${err})`,
    );
    return { item: null, error: res.errorText?.slice(0, 300) || err };
  }
  return { item: res.data, error: null };
}

export async function executeCreateInventoryAdjustment(
  makeDetailedRequest: AlegraDetailedRequestFn,
  payload: AlegraInventoryAdjustmentCreate,
  logger: Logger,
): Promise<{
  adjustment: AlegraInventoryAdjustmentResponse | null;
  error: string | null;
}> {
  if (!payload.items || payload.items.length === 0) {
    return { adjustment: null, error: "No items provided for adjustment" };
  }
  const res = await makeDetailedRequest<AlegraInventoryAdjustmentResponse>(
    "POST",
    "/inventory-adjustments",
    payload,
  );
  if (!res.ok || !res.data?.id) {
    const err = `ALEGRA_ADJUSTMENT_HTTP_${res.status}`;
    logger.warn(
      `Failed to create Alegra inventory adjustment (${err}): ${sanitizeForLog(res.errorText?.slice(0, 200) ?? "")}`,
    );
    return { adjustment: null, error: res.errorText?.slice(0, 300) || err };
  }
  return { adjustment: res.data, error: null };
}

export async function executeCreateWarehouseTransfer(
  makeDetailedRequest: AlegraDetailedRequestFn,
  payload: AlegraWarehouseTransferCreate,
  logger: Logger,
): Promise<{
  transfer: AlegraWarehouseTransferResponse | null;
  error: string | null;
}> {
  if (!payload.items || payload.items.length === 0) {
    return {
      transfer: null,
      error: "No items provided for warehouse transfer",
    };
  }
  const res = await makeDetailedRequest<AlegraWarehouseTransferResponse>(
    "POST",
    "/warehouse-transfers",
    payload,
  );
  if (!res.ok || !res.data?.id) {
    const err = `ALEGRA_TRANSFER_HTTP_${res.status}`;
    logger.warn(
      `Failed to create Alegra warehouse transfer (${err}): ${sanitizeForLog(res.errorText?.slice(0, 200) ?? "")}`,
    );
    return { transfer: null, error: res.errorText?.slice(0, 300) || err };
  }
  return { transfer: res.data, error: null };
}

export async function executeListRecentInvoices(
  makeDetailedRequest: AlegraDetailedRequestFn,
  sinceDateYmd: string,
  logger: Logger,
  maxPages = MAX_INVOICE_PAGES,
): Promise<AlegraInvoiceResponse[]> {
  const all: AlegraInvoiceResponse[] = [];
  for (let page = 0; page < maxPages; page++) {
    const start = page * ALEGRA_PAGE_SIZE;
    const res = await makeDetailedRequest<AlegraInvoiceResponse[]>(
      "GET",
      `/invoices?date_afterOrNow=${encodeURIComponent(sinceDateYmd)}&start=${start}&limit=${ALEGRA_PAGE_SIZE}&order_direction=DESC`,
    );
    if (!res.ok || !Array.isArray(res.data)) {
      logger.warn(
        `Alegra list recent invoices stopped at start=${start} (status=${res.status})`,
      );
      break;
    }
    all.push(...res.data);
    if (res.data.length < ALEGRA_PAGE_SIZE) {
      break;
    }
  }
  return all;
}

export async function executeCheckWebhooksSupport(
  makeDetailedRequest: AlegraDetailedRequestFn,
): Promise<{ supported: boolean; status: number }> {
  const res = await makeDetailedRequest<unknown>(
    "GET",
    "/webhooks/subscriptions",
  );
  return { supported: res.ok, status: res.status };
}
