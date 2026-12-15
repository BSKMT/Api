import {
  BadGatewayException,
  BadRequestException,
  NotFoundException,
  Logger,
} from "@nestjs/common";
import { Model } from "mongoose";
import { MembershipTransactionDocument } from "./schemas/membership-transaction.schema";
import { AlegraService } from "../alegra/alegra.service";
import {
  ALEGRA_PROCESSING_STALE_MS,
  sanitizeAlegraErrorForUser,
} from "../alegra/alegra.constants";
import type { AlegraBillingContext } from "../alegra/alegra.interfaces";
import { maskReference } from "../common/utils/log-redact.util";
import { formatStoredMembershipDescription } from "./membership-formatting.helpers";

const SAFE_TX_REF_REGEX = /^[A-Za-z0-9_-]{3,128}$/;

export async function processAlegraInvoicingHelper(
  deps: { alegraService: AlegraService; logger: Logger },
  transaction: MembershipTransactionDocument,
): Promise<void> {
  try {
    const description = formatStoredMembershipDescription(
      transaction.paymentPlan,
      transaction.isRenewal,
      transaction.installmentNumber,
      transaction.installmentTotal,
    );

    const context: AlegraBillingContext = {
      userId: transaction.userId,
      transactionReference: transaction.reference,
      purpose: "membership",
      amount: transaction.amount,
      description,
      paymentMethod: transaction.paymentMethod,
    };

    await deps.alegraService.processApprovedPayment(context);
  } catch (err: unknown) {
    deps.logger.warn(
      `Alegra invoicing skipped for membership ref=${maskReference(transaction.reference)}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

export async function retryMembershipInvoiceHelper(
  deps: {
    transactionModel: Model<MembershipTransactionDocument>;
    alegraService: AlegraService;
    logger?: Logger;
  },
  userId: string,
  reference: string,
): Promise<{ message: string }> {
  if (!reference || !SAFE_TX_REF_REGEX.test(reference)) {
    throw new BadRequestException("Referencia de transacción inválida");
  }

  const transaction = await deps.transactionModel.findOne({
    userId,
    reference,
  });

  if (!transaction) {
    throw new NotFoundException("Transacción de membresía no encontrada");
  }

  if (transaction.status !== "APPROVED") {
    throw new BadRequestException(
      "Solo se pueden reintentar facturas de transacciones aprobadas",
    );
  }

  if (transaction.amount <= 0) {
    throw new BadRequestException(
      "Las transacciones con monto $0 no requieren factura electrónica",
    );
  }

  const existing =
    typeof deps.alegraService.getInvoiceRecord === "function"
      ? await deps.alegraService.getInvoiceRecord(reference, "membership")
      : null;

  const isStaleProcessing =
    existing?.status === "PROCESSING" &&
    existing.alegraInvoiceId === "0" &&
    existing.updatedAt != null &&
    Date.now() - new Date(existing.updatedAt).getTime() >=
      ALEGRA_PROCESSING_STALE_MS;

  if (!existing || isStaleProcessing) {
    await processAlegraInvoicingHelper(
      {
        alegraService: deps.alegraService,
        logger: deps.logger ?? new Logger("MembershipInvoicing"),
      },
      transaction,
    );
    const created =
      typeof deps.alegraService.getInvoiceRecord === "function"
        ? await deps.alegraService.getInvoiceRecord(reference, "membership")
        : null;
    if (
      !created ||
      created.status === "FAILED" ||
      created.alegraInvoiceId === "0"
    ) {
      throw new BadGatewayException(
        sanitizeAlegraErrorForUser(created?.errorMessage) ??
          "No fue posible emitir la factura electrónica ante la DIAN en este momento.",
      );
    }
    return { message: "Factura electrónica generada exitosamente" };
  }

  const outcome = await deps.alegraService.retryFailedInvoiceDetailed(
    reference,
    "membership",
  );

  if (outcome.status === "not_eligible") {
    throw new BadRequestException(
      "No hay una factura fallida para reintentar, o ya fue procesada exitosamente",
    );
  }

  if (outcome.status === "failed") {
    throw new BadGatewayException(
      sanitizeAlegraErrorForUser(outcome.errorMessage) ??
        "No fue posible emitir la factura electrónica ante la DIAN en este momento.",
    );
  }

  return { message: "Factura electrónica generada exitosamente" };
}
