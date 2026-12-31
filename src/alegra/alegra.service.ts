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
  CreatedInvoiceData,
  ResolvedAlegraContact,
} from "./alegra.interfaces";
import { UsersService } from "../users/users.service";
import { NotificationsService } from "../notifications/notifications.service";
import { KvCacheService } from "../kv/kv-cache.service";
import { maskReference, maskAmount } from "../common/utils/log-redact.util";
import type { EnvironmentConfig } from "../config/config.interface";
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
  hasExistingIssuedInvoice,
  type RetryFailedInvoiceOutcome,
} from "./alegra-payment.helpers";
import {
  queryInvoicesForUser,
  queryInvoicePdfUrlByTransaction,
} from "./alegra-query.helpers";
import { dispatchAlegraWebhook } from "./alegra-webhook.helpers";
import {
  AlegraInventoryBase,
  type AlegraHttpClientDeps,
} from "./alegra-inventory.base";

export type AlegraInventoryWebhookHandler = (
  payload: AlegraWebhookPayload,
) => Promise<void>;

@Injectable()
export class AlegraService extends AlegraInventoryBase {
  private readonly logger = new Logger(AlegraService.name);
  private inventoryWebhookHandler: AlegraInventoryWebhookHandler | null = null;

  constructor(
    @InjectModel(AlegraInvoice.name)
    private readonly invoiceModel: Model<AlegraInvoiceDocument>,
    private readonly configService: ConfigService<EnvironmentConfig>,
    private readonly usersService: UsersService,
    private readonly notificationsService: NotificationsService,
    private readonly kvCache: KvCacheService,
  ) {
    super();
  }

  protected getHttpClientDeps(): AlegraHttpClientDeps {
    return {
      configService: this.configService,
      logger: this.logger,
    };
  }

  registerInventoryWebhookHandler(
    handler: AlegraInventoryWebhookHandler,
  ): void {
    this.inventoryWebhookHandler = handler;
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
      return hasExistingIssuedInvoice(
        this.invoiceModel,
        context.transactionReference,
        context.purpose,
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
    return dispatchAlegraWebhook(
      this.invoiceModel,
      payload,
      this.inventoryWebhookHandler,
      this.logger,
      options,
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
