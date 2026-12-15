import { Injectable, Logger } from "@nestjs/common";
import { InjectModel } from "@nestjs/mongoose";
import { ConfigService } from "@nestjs/config";
import { Model } from "mongoose";
import {
  AlegraInvoice,
  AlegraInvoiceDocument,
} from "./schemas/alegra-invoice.schema";
import type {
  AlegraWebhookPayload,
  AlegraBillingContext,
  AlegraInvoicePdfDetails,
  AlegraInvoiceResponse,
  AlegraInventoryAdjustmentCreate,
  AlegraInventoryAdjustmentResponse,
  AlegraItem,
  AlegraItemCreate,
  AlegraItemUpdate,
  AlegraWarehouse,
  AlegraWarehouseCreate,
  AlegraWarehouseTransferCreate,
  AlegraWarehouseTransferResponse,
  CreatedInvoiceData,
  ResolvedAlegraContact,
} from "./alegra.interfaces";
import { UsersService } from "../users/users.service";
import { NotificationsService } from "../notifications/notifications.service";
import { KvCacheService } from "../kv/kv-cache.service";
import {
  maskReference,
  maskAmount,
  sanitizeForLog,
} from "../common/utils/log-redact.util";
import type { EnvironmentConfig } from "../config/config.interface";
import {
  isAlegraConfigured,
  makeAlegraDetailedRequest,
  makeAlegraRequest,
  type AlegraDetailedResponse,
} from "./alegra-http.client";
import { resolveOrEnsureContact } from "./alegra-contact.helpers";
import {
  executeCreateInvoice,
  executeCreateInvoiceDetailed,
  executeCreatePayment,
  executeEmailInvoice,
  executeGetInvoicePdfDetails,
  executeGetInvoicePdfUrl,
  type CreateInvoiceDetailedResult,
} from "./alegra-api.helpers";
import {
  claimInvoiceProcessingLock,
  executeApprovedPaymentFlow,
  executeRetryFailedInvoice,
  executeRetryFailedInvoiceDetailed,
  type RetryFailedInvoiceOutcome,
} from "./alegra-payment.helpers";
import {
  queryInvoicesForUser,
  queryInvoicePdfUrlByTransaction,
} from "./alegra-query.helpers";
import { processInvoiceWebhookEvent } from "./alegra-webhook.helpers";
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

export type AlegraInventoryWebhookHandler = (
  payload: AlegraWebhookPayload,
) => Promise<void>;

@Injectable()
export class AlegraService {
  private readonly logger = new Logger(AlegraService.name);
  private inventoryWebhookHandler: AlegraInventoryWebhookHandler | null = null;

  constructor(
    @InjectModel(AlegraInvoice.name)
    private readonly invoiceModel: Model<AlegraInvoiceDocument>,
    private readonly configService: ConfigService<EnvironmentConfig>,
    private readonly usersService: UsersService,
    private readonly notificationsService: NotificationsService,
    private readonly kvCache: KvCacheService,
  ) {}

  private isConfigured(): boolean {
    return isAlegraConfigured(this.configService);
  }

  isAlegraEnabled(): boolean {
    return this.isConfigured();
  }

  registerInventoryWebhookHandler(
    handler: AlegraInventoryWebhookHandler,
  ): void {
    this.inventoryWebhookHandler = handler;
  }

  private async makeRequest<T>(
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    path: string,
    body?: unknown,
    extraHeaders?: Record<string, string>,
  ): Promise<T | null> {
    return makeAlegraRequest<T>(
      this.configService,
      this.logger,
      method,
      path,
      body,
      extraHeaders,
    );
  }

  private async makeDetailedRequest<T>(
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    path: string,
    body?: unknown,
    extraHeaders?: Record<string, string>,
  ): Promise<AlegraDetailedResponse<T>> {
    return makeAlegraDetailedRequest<T>(
      this.configService,
      this.logger,
      method,
      path,
      body,
      extraHeaders,
    );
  }

  private async resolveContact(
    userId: string,
  ): Promise<ResolvedAlegraContact | null> {
    if (!this.isConfigured()) return null;
    return resolveOrEnsureContact(
      userId,
      this.usersService,
      this.kvCache,
      (m, p) => this.makeRequest(m, p),
      (m, p, b) => this.makeDetailedRequest(m, p, b),
      this.logger,
    );
  }

  async ensureContact(userId: string): Promise<string | null> {
    const resolved = await this.resolveContact(userId);
    return resolved?.contactId ?? null;
  }

  async createInvoice(
    context: AlegraBillingContext,
    contactId: string,
  ): Promise<CreatedInvoiceData | null> {
    if (!this.isConfigured()) return null;
    return executeCreateInvoice(
      (m, p, b) => this.makeRequest(m, p, b),
      this.configService,
      this.kvCache,
      context,
      contactId,
      this.logger,
    );
  }

  async createInvoiceDetailed(
    context: AlegraBillingContext,
    contactId: string,
  ): Promise<CreateInvoiceDetailedResult> {
    if (!this.isConfigured()) {
      return { data: null, errorCode: "Alegra not configured" };
    }
    return executeCreateInvoiceDetailed(
      (m, p, b) => this.makeRequest(m, p, b),
      (m, p, b, h) => this.makeDetailedRequest(m, p, b, h),
      this.configService,
      this.kvCache,
      context,
      contactId,
      this.logger,
    );
  }

  async createPayment(
    invoiceId: string,
    amount: number,
    paymentMethod?: string | null,
  ): Promise<string | null> {
    if (!this.isConfigured()) return null;
    return executeCreatePayment(
      {
        makeRequest: (m, p, b) => this.makeRequest(m, p, b),
        makeDetailedRequest: (m, p, b, h) =>
          this.makeDetailedRequest(m, p, b, h),
        configService: this.configService,
        kvCache: this.kvCache,
        logger: this.logger,
      },
      { invoiceId, amount, paymentMethod },
    );
  }

  async emailInvoice(
    invoiceId: string,
    recipientEmail?: string | null,
  ): Promise<boolean> {
    if (!this.isConfigured()) return false;
    return executeEmailInvoice(
      (m, p, b) => this.makeRequest(m, p, b),
      invoiceId,
      recipientEmail,
      this.logger,
    );
  }

  async processApprovedPayment(
    context: AlegraBillingContext,
  ): Promise<boolean> {
    if (!this.isConfigured()) {
      this.logger.debug(
        `Alegra not configured — skipping invoicing for ref=${maskReference(context.transactionReference)}`,
      );
      return false;
    }

    if (!Number.isFinite(context.amount) || context.amount <= 0) {
      this.logger.debug(
        `Zero/non-positive amount for ref=${maskReference(context.transactionReference)} — skipping DIAN electronic invoice`,
      );
      return false;
    }

    const claimed = await claimInvoiceProcessingLock(
      this.invoiceModel,
      context,
      this.logger,
    );
    if (!claimed) {
      const existing = await this.invoiceModel
        .findOne({
          transactionReference: context.transactionReference,
          purpose: context.purpose,
        })
        .select("alegraInvoiceId status")
        .lean();
      return Boolean(
        existing &&
        existing.alegraInvoiceId !== "0" &&
        existing.status !== "FAILED",
      );
    }

    this.logger.log(
      `Processing Alegra invoicing: ref=${maskReference(context.transactionReference)} purpose=${context.purpose} amount=${maskAmount(context.amount)}`,
    );

    return executeApprovedPaymentFlow(
      context,
      {
        ensureContactFn: (uid) => this.resolveContact(uid),
        createInvoiceFn: (ctx, cid) => this.createInvoice(ctx, cid),
        createInvoiceDetailedFn: (ctx, cid) =>
          this.createInvoiceDetailed(ctx, cid),
        createPaymentFn: (iid, amt, pm) => this.createPayment(iid, amt, pm),
        emailInvoiceFn: (iid, email) => this.emailInvoice(iid, email),
      },
      this.invoiceModel,
      this.notificationsService,
      this.logger,
    );
  }

  async getInvoicesForUser(
    userId: string,
  ): Promise<Map<string, AlegraInvoiceDocument>> {
    return queryInvoicesForUser(this.invoiceModel, userId);
  }

  async getInvoicePdfUrl(invoiceId: string): Promise<string | null> {
    if (!this.isConfigured()) return null;
    return executeGetInvoicePdfUrl(
      (m, p) => this.makeRequest(m, p),
      invoiceId,
      this.logger,
    );
  }

  private async getInvoicePdfDetails(
    invoiceId: string,
  ): Promise<AlegraInvoicePdfDetails | null> {
    if (!this.isConfigured()) return null;
    return executeGetInvoicePdfDetails(
      (m, p) => this.makeRequest(m, p),
      invoiceId,
      this.logger,
    );
  }

  async getInvoicePdfUrlByTransaction(
    userId: string,
    transactionReference: string,
    purpose?: string,
  ): Promise<string | null> {
    return queryInvoicePdfUrlByTransaction(
      this.invoiceModel,
      (id) => this.getInvoicePdfDetails(id),
      userId,
      transactionReference,
      purpose,
    );
  }

  async retryFailedInvoice(
    transactionReference: string,
    purpose: string,
  ): Promise<boolean> {
    return executeRetryFailedInvoice(
      this.invoiceModel,
      (ctx) => this.processApprovedPayment(ctx),
      transactionReference,
      purpose,
      this.logger,
    );
  }

  async retryFailedInvoiceDetailed(
    transactionReference: string,
    purpose: string,
  ): Promise<RetryFailedInvoiceOutcome> {
    return executeRetryFailedInvoiceDetailed(
      this.invoiceModel,
      (ctx) => this.processApprovedPayment(ctx),
      transactionReference,
      purpose,
      this.logger,
    );
  }

  async handleWebhook(
    payload: AlegraWebhookPayload,
    options?: { rethrowOnError?: boolean },
  ): Promise<void> {
    const subject = payload?.subject;
    if (!subject || typeof subject !== "string") {
      this.logger.warn("Alegra webhook received without subject");
      return;
    }

    const safeSubject = sanitizeForLog(subject.slice(0, 100));
    const lowerSubject = safeSubject.toLowerCase();
    this.logger.log(`Alegra webhook received: subject=${safeSubject}`);
    try {
      if (lowerSubject.includes("invoice")) {
        await processInvoiceWebhookEvent(
          this.invoiceModel,
          payload,
          safeSubject,
          this.logger,
        );
      } else if (lowerSubject.includes("client")) {
        this.logger.debug(`Alegra client webhook: ${safeSubject.slice(0, 80)}`);
      } else if (lowerSubject.includes("item")) {
        this.logger.debug(`Alegra item webhook: ${safeSubject.slice(0, 80)}`);
      }

      if (
        this.inventoryWebhookHandler &&
        (lowerSubject.includes("invoice") ||
          lowerSubject.includes("item") ||
          lowerSubject.includes("inventory") ||
          lowerSubject.includes("adjustment") ||
          lowerSubject.includes("transfer"))
      ) {
        await this.inventoryWebhookHandler(payload);
      }
    } catch (err: unknown) {
      this.logger.error(
        `Alegra webhook processing failed: ${sanitizeForLog(err instanceof Error ? err.message : String(err))}`,
      );
      if (options?.rethrowOnError) {
        throw err;
      }
    }
  }

  /* ─── Inventory, Warehouses & POS Sync API Methods ────────────── */

  async listWarehouses(): Promise<AlegraWarehouse[]> {
    if (!this.isConfigured()) return [];
    return executeListWarehouses(
      (m, p, b, h) => this.makeDetailedRequest(m, p, b, h),
      this.logger,
    );
  }

  async createWarehouse(
    payload: AlegraWarehouseCreate,
  ): Promise<AlegraWarehouse | null> {
    if (!this.isConfigured()) return null;
    return executeCreateWarehouse(
      (m, p, b, h) => this.makeDetailedRequest(m, p, b, h),
      payload,
      this.logger,
    );
  }

  async updateWarehouse(
    warehouseId: string,
    payload: Partial<AlegraWarehouseCreate> & {
      status?: "active" | "inactive";
    },
  ): Promise<AlegraWarehouse | null> {
    if (!this.isConfigured()) return null;
    return executeUpdateWarehouse(
      (m, p, b, h) => this.makeDetailedRequest(m, p, b, h),
      warehouseId,
      payload,
      this.logger,
    );
  }

  async listAllItems(maxPages?: number): Promise<AlegraItem[]> {
    if (!this.isConfigured()) return [];
    return executeListAllItems(
      (m, p, b, h) => this.makeDetailedRequest(m, p, b, h),
      this.logger,
      maxPages,
    );
  }

  async getItemById(
    itemId: string,
  ): Promise<{ ok: boolean; status: number; item: AlegraItem | null }> {
    if (!this.isConfigured()) {
      return { ok: false, status: 0, item: null };
    }
    return executeGetItemById(
      (m, p, b, h) => this.makeDetailedRequest(m, p, b, h),
      itemId,
      this.logger,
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
    return executeCreateItem(
      (m, p, b, h) => this.makeDetailedRequest(m, p, b, h),
      payload,
      this.logger,
    );
  }

  async updateItem(
    itemId: string,
    payload: AlegraItemUpdate,
  ): Promise<{ item: AlegraItem | null; error: string | null }> {
    if (!this.isConfigured()) {
      return { item: null, error: "Alegra not configured" };
    }
    return executeUpdateItem(
      (m, p, b, h) => this.makeDetailedRequest(m, p, b, h),
      itemId,
      payload,
      this.logger,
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
    return executeCreateInventoryAdjustment(
      (m, p, b, h) => this.makeDetailedRequest(m, p, b, h),
      payload,
      this.logger,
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
    return executeCreateWarehouseTransfer(
      (m, p, b, h) => this.makeDetailedRequest(m, p, b, h),
      payload,
      this.logger,
    );
  }

  async listRecentInvoices(
    sinceDateYmd: string,
    maxPages?: number,
  ): Promise<AlegraInvoiceResponse[]> {
    if (!this.isConfigured()) return [];
    return executeListRecentInvoices(
      (m, p, b, h) => this.makeDetailedRequest(m, p, b, h),
      sinceDateYmd,
      this.logger,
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

  async hasKnownInvoice(alegraInvoiceId: string): Promise<boolean> {
    const exists = await this.invoiceModel.exists({ alegraInvoiceId });
    return Boolean(exists);
  }

  getInvoiceRecord(
    transactionReference: string,
    purpose: string,
  ): Promise<AlegraInvoiceDocument | null> {
    return this.invoiceModel
      .findOne({ transactionReference, purpose })
      .lean<AlegraInvoiceDocument>()
      .exec();
  }

  getInvoiceRecordsByReferences(
    references: string[],
  ): Promise<AlegraInvoiceDocument[]> {
    if (!references || references.length === 0) return Promise.resolve([]);
    return this.invoiceModel
      .find({ transactionReference: { $in: references } })
      .lean<AlegraInvoiceDocument[]>()
      .exec();
  }
}
