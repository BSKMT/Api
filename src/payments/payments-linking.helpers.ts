import * as crypto from "node:crypto";
import { Logger } from "@nestjs/common";
import { TransactionDocument } from "./schemas/transaction.schema";
import { ShopService } from "../shop/shop.service";
import { OrderAlegraSyncStatus } from "../shop/schemas/order.schema";
import { ArphaService } from "../arpha/arpha.service";
import { EventsService } from "../events/events.service";
import { AlegraService } from "../alegra/alegra.service";
import type { AlegraBillingContext } from "../alegra/alegra.interfaces";
import {
  AuditSeverity,
  type SecurityAuditService,
} from "../common/audit/security-audit.service";
import {
  maskReference,
  maskUserId,
  sanitizeForLog,
} from "../common/utils/log-redact.util";

export interface PaymentsLinkingDeps {
  shopService: ShopService;
  arphaService: ArphaService;
  eventsService: EventsService;
  logger: Logger;
  auditService?: SecurityAuditService;
}

export interface AlegraInvoicingDeps {
  shopService: ShopService;
  alegraService: AlegraService;
  eventsService?: EventsService;
  logger: Logger;
}

function recordLinkFailureAudit(
  deps: PaymentsLinkingDeps,
  transaction: TransactionDocument,
  reason: string,
): void {
  const safeRef = maskReference(transaction.reference);
  const safeUser = maskUserId(transaction.userId);
  const safeReason = sanitizeForLog(reason);
  deps.logger.error(
    `CRITICAL FINANCIAL EVENT: Failed to link approved payment ref=${safeRef} user=${safeUser} purpose=${sanitizeForLog(transaction.purpose)}: ${safeReason}`,
  );
  deps.auditService
    ?.recordEvent({
      requestId: crypto.randomUUID(),
      eventType: "APPROVED_PAYMENT_LINK_FAILED",
      severity: AuditSeverity.CRITICAL,
      clientIp: "payment-linking",
      method: "POST",
      path: "/api/payments/link",
      statusCode: 409,
      userId: transaction.userId,
      details: {
        reference: safeRef,
        purpose: transaction.purpose,
        relatedReference: transaction.relatedReference
          ? maskReference(transaction.relatedReference)
          : null,
        amount: transaction.amount,
        reason: safeReason,
      },
    })
    .catch(() => {});
}

async function linkEventOrCoursePayment(
  deps: PaymentsLinkingDeps,
  transaction: TransactionDocument,
): Promise<boolean> {
  if (transaction.purpose === "course") {
    if (typeof deps.eventsService.getEnrollmentByUserAndCourse === "function") {
      const existing = await deps.eventsService.getEnrollmentByUserAndCourse(
        transaction.userId,
        transaction.eventSlug,
      );
      if (existing?.status === "CANCELLED") {
        recordLinkFailureAudit(
          deps,
          transaction,
          "Course enrollment was CANCELLED before payment approval",
        );
        return false;
      }
    }
    await deps.eventsService.linkCoursePayment(
      transaction.userId,
      transaction.eventSlug,
      transaction.reference,
    );
    deps.logger.log(
      `Course payment linked: user=${maskUserId(transaction.userId)} course=${sanitizeForLog(transaction.eventSlug)} ref=${maskReference(transaction.reference)}`,
    );
    return true;
  }

  if (typeof deps.eventsService.getRegistration === "function") {
    const existing = await deps.eventsService.getRegistration(
      transaction.userId,
      transaction.eventSlug,
    );
    if (existing?.status === "CANCELLED") {
      recordLinkFailureAudit(
        deps,
        transaction,
        "Event registration was CANCELLED before payment approval",
      );
      return false;
    }
  }
  await deps.eventsService.linkPayment(
    transaction.userId,
    transaction.eventSlug,
    transaction.reference,
  );
  deps.logger.log(
    `Event registration payment linked: user=${maskUserId(transaction.userId)} event=${sanitizeForLog(transaction.eventSlug)} ref=${maskReference(transaction.reference)}`,
  );
  return true;
}

export async function linkPaymentByPurposeHelper(
  deps: PaymentsLinkingDeps,
  transaction: TransactionDocument,
): Promise<boolean> {
  try {
    if (transaction.purpose === "shop" && transaction.relatedReference) {
      await deps.shopService.linkOrderPayment(
        transaction.relatedReference,
        transaction.reference,
        transaction.userId,
      );
      deps.logger.log(
        `Shop order payment linked: order=${maskReference(transaction.relatedReference)} ref=${maskReference(transaction.reference)}`,
      );
      return true;
    }
    if (transaction.purpose === "arpha") {
      await deps.arphaService.linkArphaPayment(
        transaction.userId,
        transaction.eventSlug,
        transaction.reference,
        transaction.amount,
      );
      deps.logger.log(
        `ARPHA payment linked: user=${maskUserId(transaction.userId)} request=${maskReference(transaction.eventSlug)} ref=${maskReference(transaction.reference)}`,
      );
      return true;
    }
    return await linkEventOrCoursePayment(deps, transaction);
  } catch (err: unknown) {
    const reason = err instanceof Error ? err.message : String(err);
    recordLinkFailureAudit(deps, transaction, reason);
    return false;
  }
}

async function populateShopAlegraContext(
  deps: AlegraInvoicingDeps,
  transaction: TransactionDocument,
  context: AlegraBillingContext,
): Promise<string | null> {
  if (!transaction.relatedReference) return null;

  const order = await deps.shopService.getOrderByOrderNumber(
    transaction.relatedReference,
  );
  if (!order?.items || !Array.isArray(order.items)) return null;

  const products =
    typeof deps.shopService.getProductsBySlugs === "function"
      ? await deps.shopService.getProductsBySlugs(
          order.items.map((i) => i.productSlug),
        )
      : [];
  const bySlug = new Map(products.map((p) => [p.slug, p]));

  context.warehouseId = order.alegraWarehouseId ?? null;
  context.items = order.items.map((item) => {
    const prod = bySlug.get(item.productSlug);
    return {
      alegraItemId: item.alegraItemId ?? prod?.alegraItemId ?? null,
      name: item.productName,
      description: `Producto BSK — ${item.productSlug}`,
      reference: item.sku ?? prod?.sku ?? item.productSlug,
      price: item.unitPrice,
      quantity: item.quantity,
    };
  });
  // Keep Alegra itemized invoice sum equal to transaction.amount so product stock still deducts cleanly.
  if (typeof order.shippingCost === "number" && order.shippingCost > 0) {
    const carrierLabel = order.carrierName ? ` (${order.carrierName})` : "";
    context.items.push({
      alegraItemId: null,
      name: `Envío Nacional${carrierLabel}`,
      description: `Logística de envío Skydropx — ${order.orderNumber}`,
      reference: "BSKMT-SHIPPING",
      price: Math.round(order.shippingCost),
      quantity: 1,
    });
  }
  return order.orderNumber;
}

async function populateEventAlegraContext(
  deps: AlegraInvoicingDeps,
  transaction: TransactionDocument,
  context: AlegraBillingContext,
): Promise<void> {
  if (!deps.eventsService) return;
  const eventLookup =
    typeof deps.eventsService.getInternalEventForInvoicing === "function"
      ? deps.eventsService.getInternalEventForInvoicing(transaction.eventSlug)
      : deps.eventsService.getEventBySlug(transaction.eventSlug);
  const [event, registration] = await Promise.all([
    eventLookup,
    deps.eventsService.getRegistration(
      transaction.userId,
      transaction.eventSlug,
    ),
  ]);
  if (!event) return;

  const seatQty = Math.max(
    1,
    registration?.seatCount ?? (transaction.hasCompanion ? 2 : 1),
  );
  context.warehouseId = event.alegraWarehouseId ?? null;
  const ref = `evt-${event.slug}`.slice(0, 45);
  const baseUnitPrice = Math.floor(transaction.amount / seatQty);
  const remainder = Math.round(transaction.amount) - baseUnitPrice * seatQty;
  if (seatQty > 1 && remainder !== 0) {
    // Split odd totals across exact-sum lines so Alegra deducts all seats without balance mismatch.
    context.items = [
      {
        alegraItemId: event.alegraItemId ?? null,
        name: event.title,
        description: transaction.description,
        reference: ref,
        price: baseUnitPrice,
        quantity: seatQty - 1,
      },
      {
        alegraItemId: event.alegraItemId ?? null,
        name: event.title,
        description: transaction.description,
        reference: ref,
        price: baseUnitPrice + remainder,
        quantity: 1,
      },
    ];
    return;
  }
  context.items = [
    {
      alegraItemId: event.alegraItemId ?? null,
      name: event.title,
      description: transaction.description,
      reference: ref,
      price: baseUnitPrice,
      quantity: seatQty,
    },
  ];
}

async function populateCourseAlegraContext(
  deps: AlegraInvoicingDeps,
  transaction: TransactionDocument,
  context: AlegraBillingContext,
): Promise<void> {
  if (!deps.eventsService) return;
  const course =
    typeof deps.eventsService.getInternalCourseForInvoicing === "function"
      ? await deps.eventsService.getInternalCourseForInvoicing(
          transaction.eventSlug,
        )
      : await deps.eventsService.getCourseBySlug(transaction.eventSlug);
  if (!course) return;

  context.warehouseId = course.alegraWarehouseId ?? null;
  context.items = [
    {
      alegraItemId: course.alegraItemId ?? null,
      name: course.title,
      description: transaction.description,
      reference: `crs-${course.slug}`.slice(0, 45),
      price: transaction.amount,
      quantity: 1,
    },
  ];
}

async function markAlegraPostSyncState(
  deps: AlegraInvoicingDeps,
  transaction: TransactionDocument,
  orderNumberToMark: string | null,
  invoiced: boolean,
): Promise<void> {
  if (!invoiced) {
    if (
      orderNumberToMark &&
      typeof deps.shopService.markOrderAlegraSynced === "function"
    ) {
      await deps.shopService
        .markOrderAlegraSynced(orderNumberToMark, OrderAlegraSyncStatus.FAILED)
        .catch(() => {});
    }
    return;
  }
  if (
    orderNumberToMark &&
    typeof deps.shopService.markOrderAlegraSynced === "function"
  ) {
    await deps.shopService
      .markOrderAlegraSynced(orderNumberToMark, OrderAlegraSyncStatus.INVOICED)
      .catch(() => {});
  }
  if (
    transaction.purpose === "event" &&
    typeof deps.eventsService?.markRegistrationAlegraSynced === "function"
  ) {
    await deps.eventsService
      .markRegistrationAlegraSynced(transaction.userId, transaction.eventSlug)
      .catch(() => {});
  }
  if (
    transaction.purpose === "course" &&
    typeof deps.eventsService?.markCourseEnrollmentAlegraSynced === "function"
  ) {
    await deps.eventsService
      .markCourseEnrollmentAlegraSynced(
        transaction.userId,
        transaction.eventSlug,
      )
      .catch(() => {});
  }
}

export async function processAlegraInvoicingHelper(
  deps: AlegraInvoicingDeps,
  transaction: TransactionDocument,
): Promise<void> {
  try {
    const context: AlegraBillingContext = {
      userId: transaction.userId,
      transactionReference: transaction.reference,
      purpose: transaction.purpose,
      amount: transaction.amount,
      description: transaction.description,
      paymentMethod: transaction.paymentMethod,
      idempotencyKey: `bskmt-${transaction.purpose}-${transaction.reference}`,
    };

    let orderNumberToMark: string | null = null;
    if (transaction.purpose === "shop") {
      orderNumberToMark = await populateShopAlegraContext(
        deps,
        transaction,
        context,
      );
    } else if (transaction.purpose === "event") {
      await populateEventAlegraContext(deps, transaction, context);
    } else if (transaction.purpose === "course") {
      await populateCourseAlegraContext(deps, transaction, context);
    }

    const invoiced = await deps.alegraService.processApprovedPayment(context);
    await markAlegraPostSyncState(
      deps,
      transaction,
      orderNumberToMark,
      invoiced === true,
    );
  } catch (err: unknown) {
    deps.logger.warn(
      `Alegra invoicing skipped for ref=${maskReference(transaction.reference)}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}
