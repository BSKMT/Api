import type {
  AlegraBillingContext,
  AlegraInvoiceCreate,
  AlegraPaymentCreate,
} from "./alegra.interfaces";
import {
  ALEGRA_CO_PAYMENT_FORM_CASH,
  ALEGRA_CO_INVOICE_TYPE_NATIONAL,
  ALEGRA_CO_OPERATION_TYPE_STANDARD,
  isValidAlegraId,
  mapPaymentMethod,
} from "./alegra.constants";
import { getBogotaDateString } from "./alegra-discovery.helpers";

export type AlegraHttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export {
  isInvalidUnspscProductKey,
  discoverDefaultItemId,
  discoverElectronicNumberTemplateId,
  discoverDefaultBankAccountId,
  discoverDefaultSellerId,
} from "./alegra-discovery.helpers";

function buildFallbackReference(purpose: string): string {
  const clean = purpose.replace(/[^A-Za-z0-9_-]/g, "").toUpperCase();
  return `BSKMT-${clean || "GENERIC"}`.slice(0, 45);
}

export function buildInvoiceItems(
  context: AlegraBillingContext,
  itemId: string,
): AlegraInvoiceCreate["items"] {
  const fallbackRef = buildFallbackReference(context.purpose);
  if (context.items && context.items.length > 0) {
    const validItems = context.items.filter(
      (i) =>
        Number.isFinite(i.price) &&
        i.price > 0 &&
        Number.isFinite(i.quantity) &&
        i.quantity > 0,
    );
    const itemsSum = Math.round(
      validItems.reduce((sum, i) => sum + i.price * i.quantity, 0),
    );
    // Only emit itemized lines when their sum matches the paid amount so
    // Alegra POST /payments never fails with balance mismatch.
    if (
      validItems.length === context.items.length &&
      itemsSum === Math.round(context.amount)
    ) {
      return validItems.map((item) => ({
        id: isValidAlegraId(item.alegraItemId)
          ? String(item.alegraItemId)
          : itemId,
        name: String(item.name).slice(0, 150),
        description: item.description
          ? String(item.description).slice(0, 500)
          : undefined,
        reference: item.reference
          ? String(item.reference).slice(0, 45)
          : fallbackRef,
        price: item.price,
        quantity: item.quantity,
      }));
    }

    const singleLinkedItemId =
      context.items.length === 1 &&
      isValidAlegraId(context.items[0].alegraItemId)
        ? String(context.items[0].alegraItemId)
        : itemId;

    const summary = context.items
      .map((i) => `${i.quantity}x ${i.name}`)
      .join(", ")
      .slice(0, 500);
    return [
      {
        id: singleLinkedItemId,
        name: String(context.description).slice(0, 150),
        description: summary || undefined,
        reference: fallbackRef,
        price: context.amount,
        quantity: 1,
      },
    ];
  }

  return [
    {
      id: itemId,
      name: String(context.description).slice(0, 150),
      reference: fallbackRef,
      price: context.amount,
      quantity: 1,
    },
  ];
}

export function buildInvoicePayload(
  context: AlegraBillingContext,
  contactId: string,
  itemId: string,
  sellerId?: string | null,
  numberTemplateId?: string | null,
): AlegraInvoiceCreate {
  const dateStr = getBogotaDateString();
  const methodMapping = mapPaymentMethod(context.paymentMethod);

  const payload: AlegraInvoiceCreate = {
    date: dateStr,
    dueDate: dateStr,
    client: contactId,
    items: buildInvoiceItems(context, itemId),
    status: "open",
    observations: `BSKMT — Ref: ${context.transactionReference}`,
    termsConditions:
      "BSK Motorcycle Team — Factura electrónica generada automáticamente.",
    paymentMethod: methodMapping.invoice,
    paymentForm: ALEGRA_CO_PAYMENT_FORM_CASH,
    type: ALEGRA_CO_INVOICE_TYPE_NATIONAL,
    operationType: ALEGRA_CO_OPERATION_TYPE_STANDARD,
    stamp: { generateStamp: true },
  };

  if (isValidAlegraId(context.warehouseId)) {
    payload.warehouse = { id: String(context.warehouseId) };
  }
  const effectiveSellerId = isValidAlegraId(context.sellerId)
    ? String(context.sellerId)
    : sellerId;
  const effectiveTemplateId = isValidAlegraId(context.numberTemplateId)
    ? String(context.numberTemplateId)
    : numberTemplateId;

  if (effectiveSellerId) payload.seller = effectiveSellerId;
  if (effectiveTemplateId) payload.numberTemplate = { id: effectiveTemplateId };
  return payload;
}

export function buildPaymentPayload(
  invoiceId: string,
  amount: number,
  bankAccountId: string,
  paymentMethod?: string | null,
): AlegraPaymentCreate {
  const dateStr = getBogotaDateString();
  const methodMapping = mapPaymentMethod(paymentMethod);

  return {
    date: dateStr,
    bankAccount: bankAccountId,
    type: "in",
    paymentMethod: methodMapping.payment,
    invoices: [{ id: invoiceId, amount }],
  };
}
