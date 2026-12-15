import {
  BadGatewayException,
  BadRequestException,
  NotFoundException,
  ConflictException,
  Logger,
} from "@nestjs/common";
import { Model } from "mongoose";
import { TransactionDocument } from "./schemas/transaction.schema";
import { SubmitCompanionDto } from "./dto/submit-companion.dto";
import { AlegraService } from "../alegra/alegra.service";
import {
  ALEGRA_ALLOWED_PURPOSES,
  ALEGRA_PROCESSING_STALE_MS,
  sanitizeAlegraErrorForUser,
} from "../alegra/alegra.constants";
import { maskReference } from "../common/utils/log-redact.util";
import type { KvCacheService } from "../kv/kv-cache.service";

const SAFE_TX_REF_REGEX = /^[A-Za-z0-9_-]{3,128}$/;

const COMPANION_ALLOWED_STATUSES = ["PENDING", "PROCESSING", "APPROVED"];

export async function submitCompanionDataHelper(
  deps: { transactionModel: Model<TransactionDocument>; logger: Logger },
  userId: string,
  reference: string,
  dto: SubmitCompanionDto,
) {
  const updated = await deps.transactionModel.findOneAndUpdate(
    {
      userId,
      reference,
      hasCompanion: true,
      status: { $in: COMPANION_ALLOWED_STATUSES },
      $or: [{ companionData: null }, { companionData: { $exists: false } }],
    },
    {
      $set: {
        companionData: {
          fullName: dto.fullName,
          documentId: dto.documentId,
          phone: dto.phone,
          email: dto.email,
        },
      },
    },
    { returnDocument: "after" },
  );

  if (!updated) {
    const existing = await deps.transactionModel.findOne({ userId, reference });
    if (!existing) {
      throw new NotFoundException("Transacción no encontrada");
    }
    if (!existing.hasCompanion) {
      throw new BadRequestException("Esta transacción no incluye acompañante");
    }
    if (existing.companionData) {
      throw new ConflictException(
        "Los datos del acompañante ya fueron registrados",
      );
    }
    throw new BadRequestException(
      "No se pueden registrar datos de acompañante para una transacción en este estado",
    );
  }

  deps.logger.log(
    `Companion data submitted for reference: ${maskReference(reference)}`,
  );

  return { message: "Datos del acompañante registrados exitosamente" };
}

export async function getTransactionsByUserHelper(
  deps: {
    transactionModel: Model<TransactionDocument>;
    alegraService: AlegraService;
  },
  userId: string,
) {
  const transactions = await deps.transactionModel
    .find({ userId })
    .sort({ createdAt: -1 })
    .limit(200)
    .select("-webhookEvents -__v");

  const alegraInvoices = await deps.alegraService.getInvoicesForUser(userId);

  return transactions.map((t) => {
    const key = `${t.reference}:${t.purpose}`;
    const inv = alegraInvoices.get(key);

    return {
      reference: t.reference,
      eventSlug: t.eventSlug,
      status: t.status,
      amount: t.amount,
      description: t.description,
      tier: t.tier,
      purpose: t.purpose,
      relatedReference: t.relatedReference,
      hasCompanion: t.hasCompanion,
      companionData: t.companionData
        ? {
            fullName: t.companionData.fullName,
            documentId: t.companionData.documentId,
            phone: t.companionData.phone,
            email: t.companionData.email,
          }
        : null,
      paymentMethod: t.paymentMethod,
      createdAt: t.createdAt,
      invoice: inv
        ? {
            alegraInvoiceId: inv.alegraInvoiceId,
            invoiceNumber: inv.alegraInvoiceNumber,
            cufe: inv.cufe,
            stampStatus: inv.stampStatus,
            status: inv.status,
            emailed: inv.emailed,
            errorMessage: sanitizeAlegraErrorForUser(inv.errorMessage),
          }
        : null,
    };
  });
}

export async function cancelPendingTransactionHelper(
  deps: {
    transactionModel: Model<TransactionDocument>;
    logger: Logger;
    kvCache?: KvCacheService;
  },
  userId: string,
  reference: string,
): Promise<{ message: string }> {
  const updated = await deps.transactionModel.findOneAndUpdate(
    {
      userId,
      reference,
      status: "PENDING",
    },
    { $set: { status: "VOIDED" } },
    { returnDocument: "after" },
  );

  if (!updated) {
    const existing = await deps.transactionModel.findOne({ userId, reference });
    if (!existing) {
      throw new NotFoundException("Transacción no encontrada");
    }
    throw new BadRequestException(
      "Solo se pueden cancelar transacciones pendientes",
    );
  }

  if (deps.kvCache) {
    await deps.kvCache
      .delete(`pay:status:${userId}:${reference}`, true)
      .catch(() => {});
  }

  deps.logger.log(
    `Transaction cancelled by user: ref=${maskReference(reference)}`,
  );

  return { message: "Transacción cancelada exitosamente" };
}

export async function retryInvoiceHelper(
  deps: {
    transactionModel: Model<TransactionDocument>;
    alegraService: AlegraService;
    processAlegraInvoicing?: (
      transaction: TransactionDocument,
    ) => Promise<void>;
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
    throw new NotFoundException("Transacción no encontrada");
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
      ? await deps.alegraService.getInvoiceRecord(
          reference,
          transaction.purpose,
        )
      : null;

  const isStaleProcessing =
    existing?.status === "PROCESSING" &&
    existing.alegraInvoiceId === "0" &&
    existing.updatedAt != null &&
    Date.now() - new Date(existing.updatedAt).getTime() >=
      ALEGRA_PROCESSING_STALE_MS;

  if (
    (!existing || isStaleProcessing) &&
    typeof deps.processAlegraInvoicing === "function"
  ) {
    await deps.processAlegraInvoicing(transaction);
    const created =
      typeof deps.alegraService.getInvoiceRecord === "function"
        ? await deps.alegraService.getInvoiceRecord(
            reference,
            transaction.purpose,
          )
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
    transaction.purpose,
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

export async function getInvoicePdfUrlHelper(
  deps: {
    transactionModel: Model<TransactionDocument>;
    alegraService: AlegraService;
  },
  userId: string,
  reference: string,
  purpose?: string,
): Promise<{ pdfUrl: string }> {
  if (!reference || !SAFE_TX_REF_REGEX.test(reference)) {
    throw new BadRequestException("Referencia de factura inválida");
  }
  if (purpose && !ALEGRA_ALLOWED_PURPOSES.has(purpose)) {
    throw new BadRequestException("Parámetro purpose inválido");
  }

  const transaction = await deps.transactionModel.findOne({
    userId,
    reference,
  });

  const effectivePurpose = transaction?.purpose ?? purpose;

  if (!transaction && !effectivePurpose) {
    throw new NotFoundException("Transacción no encontrada");
  }

  const pdfUrl = await deps.alegraService.getInvoicePdfUrlByTransaction(
    userId,
    reference,
    effectivePurpose ?? "membership",
  );

  if (!pdfUrl) {
    throw new BadRequestException(
      "La factura electrónica no está disponible para descarga. Puede estar pendiente de generación o no configurada.",
    );
  }

  return { pdfUrl };
}

export async function checkPendingForPurposeHelper(
  transactionModel: Model<TransactionDocument>,
  userId: string,
  purpose: string,
  eventSlug?: string,
): Promise<{ hasPending: boolean; reference: string | null }> {
  const query: Record<string, unknown> = {
    userId,
    purpose,
    status: { $in: ["PENDING", "PROCESSING"] },
  };
  if (eventSlug) query.eventSlug = eventSlug;

  const pending = await transactionModel.findOne(query).sort({ createdAt: -1 });

  return {
    hasPending: !!pending,
    reference: pending?.reference ?? null,
  };
}

export async function assertNoPendingForPurposeHelper(
  transactionModel: Model<TransactionDocument>,
  userId: string,
  purpose: string,
  eventSlug: string,
): Promise<void> {
  const { hasPending, reference } = await checkPendingForPurposeHelper(
    transactionModel,
    userId,
    purpose,
    eventSlug,
  );
  if (hasPending && reference) {
    throw new ConflictException(
      `Ya tienes una transacción pendiente (${reference}). Continúa o cancélala antes de iniciar una nueva.`,
    );
  }
}
