import type { Logger } from "@nestjs/common";
import type { ConfigService } from "@nestjs/config";
import type { EnvironmentConfig } from "../config/config.interface";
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
import {
  isAlegraConfigured,
  makeAlegraDetailedRequest,
  makeAlegraRequest,
  type AlegraDetailedResponse,
  type AlegraHttpMethod,
} from "./alegra-http.client";
import {
  executeCheckWebhooksSupport,
  executeCreateInventoryAdjustment,
  executeCreateItem,
  executeCreateWarehouse,
  executeCreateWarehouseTransfer,
  executeFindItemByReference,
  executeGetItemById,
  executeListAllItems,
  executeListRecentInvoices,
  executeListWarehouses,
  executeUpdateItem,
  executeUpdateWarehouse,
} from "./alegra-inventory.helpers";

export interface AlegraHttpClientDeps {
  configService: ConfigService<EnvironmentConfig>;
  logger: Logger;
}

export abstract class AlegraInventoryBase {
  protected abstract getHttpClientDeps(): AlegraHttpClientDeps;

  protected isConfigured(): boolean {
    return isAlegraConfigured(this.getHttpClientDeps().configService);
  }

  isAlegraEnabled(): boolean {
    return this.isConfigured();
  }

  protected async makeRequest<T>(
    method: AlegraHttpMethod,
    path: string,
    body?: unknown,
    extraHeaders?: Record<string, string>,
  ): Promise<T | null> {
    const { configService, logger } = this.getHttpClientDeps();
    return makeAlegraRequest<T>(
      configService,
      logger,
      method,
      path,
      body,
      extraHeaders,
    );
  }

  protected async makeDetailedRequest<T>(
    method: AlegraHttpMethod,
    path: string,
    body?: unknown,
    extraHeaders?: Record<string, string>,
  ): Promise<AlegraDetailedResponse<T>> {
    const { configService, logger } = this.getHttpClientDeps();
    return makeAlegraDetailedRequest<T>(
      configService,
      logger,
      method,
      path,
      body,
      extraHeaders,
    );
  }

  /* ─── Inventory, Warehouses & POS Sync API Methods ────────────── */

  async listWarehouses(): Promise<AlegraWarehouse[]> {
    if (!this.isConfigured()) return [];
    const { logger } = this.getHttpClientDeps();
    return executeListWarehouses(
      (m, p, b, h) => this.makeDetailedRequest(m, p, b, h),
      logger,
    );
  }

  async createWarehouse(
    payload: AlegraWarehouseCreate,
  ): Promise<AlegraWarehouse | null> {
    if (!this.isConfigured()) return null;
    const { logger } = this.getHttpClientDeps();
    return executeCreateWarehouse(
      (m, p, b, h) => this.makeDetailedRequest(m, p, b, h),
      payload,
      logger,
    );
  }

  async updateWarehouse(
    warehouseId: string,
    payload: Partial<AlegraWarehouseCreate> & {
      status?: "active" | "inactive";
    },
  ): Promise<AlegraWarehouse | null> {
    if (!this.isConfigured()) return null;
    const { logger } = this.getHttpClientDeps();
    return executeUpdateWarehouse(
      (m, p, b, h) => this.makeDetailedRequest(m, p, b, h),
      warehouseId,
      payload,
      logger,
    );
  }

  async listAllItems(maxPages?: number): Promise<AlegraItem[]> {
    if (!this.isConfigured()) return [];
    const { logger } = this.getHttpClientDeps();
    return executeListAllItems(
      (m, p, b, h) => this.makeDetailedRequest(m, p, b, h),
      logger,
      maxPages,
    );
  }

  async getItemById(
    itemId: string,
  ): Promise<{ ok: boolean; status: number; item: AlegraItem | null }> {
    if (!this.isConfigured()) {
      return { ok: false, status: 0, item: null };
    }
    const { logger } = this.getHttpClientDeps();
    return executeGetItemById(
      (m, p, b, h) => this.makeDetailedRequest(m, p, b, h),
      itemId,
      logger,
    );
  }

  async findItemByReference(reference: string): Promise<AlegraItem | null> {
    if (!this.isConfigured()) return null;
    return executeFindItemByReference(
      (m, p, b, h) => this.makeDetailedRequest(m, p, b, h),
      reference,
    );
  }

  async createItem(
    payload: AlegraItemCreate,
  ): Promise<{ item: AlegraItem | null; error: string | null }> {
    if (!this.isConfigured()) {
      return { item: null, error: "Alegra not configured" };
    }
    const { logger } = this.getHttpClientDeps();
    return executeCreateItem(
      (m, p, b, h) => this.makeDetailedRequest(m, p, b, h),
      payload,
      logger,
    );
  }

  async updateItem(
    itemId: string,
    payload: AlegraItemUpdate,
  ): Promise<{ item: AlegraItem | null; error: string | null }> {
    if (!this.isConfigured()) {
      return { item: null, error: "Alegra not configured" };
    }
    const { logger } = this.getHttpClientDeps();
    return executeUpdateItem(
      (m, p, b, h) => this.makeDetailedRequest(m, p, b, h),
      itemId,
      payload,
      logger,
    );
  }

  async createInventoryAdjustment(
    payload: AlegraInventoryAdjustmentCreate,
  ): Promise<{
    adjustment: AlegraInventoryAdjustmentResponse | null;
    error: string | null;
  }> {
    if (!this.isConfigured()) {
      return { adjustment: null, error: "Alegra not configured" };
    }
    const { logger } = this.getHttpClientDeps();
    return executeCreateInventoryAdjustment(
      (m, p, b, h) => this.makeDetailedRequest(m, p, b, h),
      payload,
      logger,
    );
  }

  async createWarehouseTransfer(
    payload: AlegraWarehouseTransferCreate,
  ): Promise<{
    transfer: AlegraWarehouseTransferResponse | null;
    error: string | null;
  }> {
    if (!this.isConfigured()) {
      return { transfer: null, error: "Alegra not configured" };
    }
    const { logger } = this.getHttpClientDeps();
    return executeCreateWarehouseTransfer(
      (m, p, b, h) => this.makeDetailedRequest(m, p, b, h),
      payload,
      logger,
    );
  }

  async listRecentInvoices(
    sinceDateYmd: string,
    maxPages?: number,
  ): Promise<AlegraInvoiceResponse[]> {
    if (!this.isConfigured()) return [];
    const { logger } = this.getHttpClientDeps();
    return executeListRecentInvoices(
      (m, p, b, h) => this.makeDetailedRequest(m, p, b, h),
      sinceDateYmd,
      logger,
      maxPages,
    );
  }

  async checkWebhooksSupport(): Promise<{
    supported: boolean;
    status: number;
  }> {
    if (!this.isConfigured()) {
      return { supported: false, status: 0 };
    }
    return executeCheckWebhooksSupport((m, p, b, h) =>
      this.makeDetailedRequest(m, p, b, h),
    );
  }
}
