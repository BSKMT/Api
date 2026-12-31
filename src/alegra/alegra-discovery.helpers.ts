import { Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import type { AlegraNumberTemplate } from "./alegra.interfaces";
import {
  ALEGRA_KV_PREFIX,
  ALEGRA_TEMPLATE_CACHE_TTL,
} from "./alegra.constants";
import type { AlegraHttpMethod } from "./alegra-http.client";
import type { KvCacheService } from "../kv/kv-cache.service";
import type { EnvironmentConfig } from "../config/config.interface";
import { sanitizeForLog } from "../common/utils/log-redact.util";

interface AlegraCatalogItem {
  id: string | number;
  name?: string;
  reference?: string;
  status?: string;
  productKey?: string | null;
}

const UNSPSC_EIGHT_DIGITS_REGEX = /^\d{8}$/;

/**
 * Validates Colombia DIAN 2.1 UNSPSC productKey values stored on Alegra catalog items.
 * - `null`/empty is permitted (Alegra stamps with non-blocking FAZ09 observation).
 * - Non-empty values must be an 8-digit Level-4 Commodity code (never a Level-1/2/3
 *   Segment/Family/Class header ending in "00" such as "94121500", which Alegra
 *   rejects with HTTP 400 "El campo código del producto/servicio seleccionado es inválido").
 */
export function isInvalidUnspscProductKey(productKey?: string | null): boolean {
  if (productKey === null || productKey === undefined) return false;
  const trimmed = String(productKey).trim();
  if (trimmed.length === 0) return false;
  return !UNSPSC_EIGHT_DIGITS_REGEX.test(trimmed) || trimmed.endsWith("00");
}

export function getBogotaDateString(): string {
  return new Date().toLocaleDateString("sv-SE", {
    timeZone: "America/Bogota",
  });
}

function getConfiguredId(
  configService: ConfigService<EnvironmentConfig>,
  key: keyof EnvironmentConfig,
): string | null {
  const val = configService.get(key, { infer: true });
  return typeof val === "string" && val.trim().length > 0 ? val.trim() : null;
}

function pickBestActiveItem(
  items: AlegraCatalogItem[] | null,
  logger?: Logger,
): AlegraCatalogItem | null {
  if (!Array.isArray(items) || items.length === 0) return null;
  const activeItems = items.filter((i) => i?.id && i.status !== "inactive");
  if (activeItems.length === 0) return null;

  const isPreferred = (i: AlegraCatalogItem): boolean =>
    i.reference === "BSKMT-GENERIC" ||
    Boolean(i.name?.toLowerCase().includes("ingreso bskmt"));

  const validItems = activeItems.filter(
    (i) => !isInvalidUnspscProductKey(i.productKey),
  );
  const preferredValid = validItems.find(isPreferred);
  if (preferredValid) return preferredValid;

  const preferredAny = activeItems.find(isPreferred);
  if (preferredAny && isInvalidUnspscProductKey(preferredAny.productKey)) {
    logger?.warn(
      `Alegra preferred catalog item id=${sanitizeForLog(String(preferredAny.id))} has invalid UNSPSC productKey="${sanitizeForLog(String(preferredAny.productKey))}" — skipping in favor of valid active item`,
    );
  }

  return validItems[0] ?? preferredAny ?? activeItems[0];
}

export async function discoverDefaultItemId(
  configService: ConfigService<EnvironmentConfig>,
  kvCache: KvCacheService,
  makeRequest: <T>(method: AlegraHttpMethod, path: string) => Promise<T | null>,
  logger: Logger,
): Promise<string | null> {
  const configured = getConfiguredId(configService, "ALEGRA_ITEM_ID");
  if (configured) return configured;

  const cacheKey = `${ALEGRA_KV_PREFIX}default_item_id`;
  const cached = await kvCache.get<string>(cacheKey, true);
  if (cached) return cached;

  try {
    const matched = await makeRequest<AlegraCatalogItem[]>(
      "GET",
      "/items?query=Ingreso%20BSKMT&limit=10",
    );
    const chosen =
      pickBestActiveItem(matched, logger) ??
      pickBestActiveItem(
        await makeRequest<AlegraCatalogItem[]>("GET", "/items?limit=30"),
        logger,
      );

    if (chosen?.id) {
      if (isInvalidUnspscProductKey(chosen.productKey)) {
        logger.warn(
          `Alegra auto-discovered item id=${sanitizeForLog(String(chosen.id))} has invalid UNSPSC productKey="${sanitizeForLog(String(chosen.productKey))}" — DIAN 2.1 stamping may fail until updated in Alegra`,
        );
      }
      const idStr = String(chosen.id);
      await kvCache.set(cacheKey, idStr, 86400, true);
      logger.log(
        `Alegra default item auto-discovered: id=${sanitizeForLog(idStr)} name="${sanitizeForLog(chosen.name ?? "")}"`,
      );
      return idStr;
    }
  } catch (err) {
    logger.error(
      `Error discovering default item from Alegra API: ${sanitizeForLog(err instanceof Error ? err.message : String(err))}`,
    );
  }

  return null;
}

function isValidActiveElectronicTemplate(
  tpl: AlegraNumberTemplate,
  todayBogota: string,
): boolean {
  if (!tpl?.id) return false;
  if (tpl.documentType !== "invoice") return false;
  if (tpl.isElectronic !== true) return false;
  if (tpl.status === "inactive") return false;
  if (tpl.endDate && tpl.endDate < todayBogota) return false;
  return true;
}

export async function discoverElectronicNumberTemplateId(
  configService: ConfigService<EnvironmentConfig>,
  kvCache: KvCacheService,
  makeRequest: <T>(method: AlegraHttpMethod, path: string) => Promise<T | null>,
  logger: Logger,
): Promise<string | null> {
  const configured = getConfiguredId(
    configService,
    "ALEGRA_NUMBER_TEMPLATE_ID",
  );
  if (configured) return configured;

  const cacheKey = `${ALEGRA_KV_PREFIX}electronic_number_template_id`;
  const cached = await kvCache.get<string>(cacheKey, true);
  if (cached) return cached;

  try {
    const templates = await makeRequest<AlegraNumberTemplate[]>(
      "GET",
      "/number-templates",
    );
    if (!Array.isArray(templates) || templates.length === 0) return null;

    const todayBogota = getBogotaDateString();
    const eligible = templates.filter((t) =>
      isValidActiveElectronicTemplate(t, todayBogota),
    );
    const chosen = eligible.find((t) => t.isDefault === true) ?? eligible[0];

    if (chosen?.id) {
      const idStr = String(chosen.id);
      await kvCache.set(cacheKey, idStr, ALEGRA_TEMPLATE_CACHE_TTL, true);
      logger.log(
        `Alegra electronic number template discovered: id=${sanitizeForLog(idStr)} prefix=${sanitizeForLog(chosen.prefix ?? "")}`,
      );
      return idStr;
    }
  } catch (err) {
    logger.error(
      `Error discovering electronic number template from Alegra API: ${sanitizeForLog(err instanceof Error ? err.message : String(err))}`,
    );
  }

  return null;
}

export async function discoverDefaultBankAccountId(
  configService: ConfigService<EnvironmentConfig>,
  kvCache: KvCacheService,
  makeRequest: <T>(method: AlegraHttpMethod, path: string) => Promise<T | null>,
  logger: Logger,
): Promise<string | null> {
  const configured = getConfiguredId(configService, "ALEGRA_BANK_ACCOUNT_ID");
  if (configured) return configured;

  const cacheKey = `${ALEGRA_KV_PREFIX}default_bank_account_id`;
  const cached = await kvCache.get<string>(cacheKey, true);
  if (cached) return cached;

  try {
    const accounts = await makeRequest<
      Array<{ id: string | number; name?: string; status?: string }>
    >("GET", "/bank-accounts?limit=30");
    const active = Array.isArray(accounts)
      ? accounts.filter((a) => a?.id && a.status !== "inactive")
      : [];
    const chosen =
      active.find((a) => a.name?.toUpperCase().includes("BOLD")) ?? active[0];
    if (chosen?.id) {
      const idStr = String(chosen.id);
      await kvCache.set(cacheKey, idStr, 86400, true);
      logger.log(
        `Alegra default bank account auto-discovered: id=${sanitizeForLog(idStr)} name="${sanitizeForLog(chosen.name ?? "")}"`,
      );
      return idStr;
    }
  } catch (err) {
    logger.error(
      `Error discovering default bank account from Alegra API: ${sanitizeForLog(err instanceof Error ? err.message : String(err))}`,
    );
  }

  return null;
}

export async function discoverDefaultSellerId(
  configService: ConfigService<EnvironmentConfig>,
  kvCache: KvCacheService,
  makeRequest: <T>(method: AlegraHttpMethod, path: string) => Promise<T | null>,
  logger: Logger,
): Promise<string | null> {
  const configured = getConfiguredId(configService, "ALEGRA_SELLER_ID");
  if (configured) return configured;

  const cacheKey = `${ALEGRA_KV_PREFIX}default_seller_id`;
  const cached = await kvCache.get<string>(cacheKey, true);
  if (cached) return cached;

  try {
    const sellers = await makeRequest<
      Array<{ id: string | number; name?: string; status?: string }>
    >("GET", "/sellers?limit=30");
    const active = Array.isArray(sellers)
      ? sellers.filter((s) => s?.id && s.status !== "inactive")
      : [];
    const chosen =
      active.find(
        (s) =>
          s.name?.toUpperCase().includes("VENTAS") ||
          s.name?.toUpperCase().includes("BSKMT"),
      ) ?? active[0];
    if (chosen?.id) {
      const idStr = String(chosen.id);
      await kvCache.set(cacheKey, idStr, 86400, true);
      logger.log(
        `Alegra default seller auto-discovered: id=${sanitizeForLog(idStr)} name="${sanitizeForLog(chosen.name ?? "")}"`,
      );
      return idStr;
    }
  } catch (err) {
    logger.error(
      `Error discovering default seller from Alegra API: ${sanitizeForLog(err instanceof Error ? err.message : String(err))}`,
    );
  }

  return null;
}
