import { BadRequestException, NotFoundException } from "@nestjs/common";
import { Model, Types } from "mongoose";
import type { SuraQuoteDocument } from "./schemas/sura-quote.schema";
import type { SuraPolicyIssuanceDocument } from "./schemas/sura-policy-issuance.schema";

const MAX_LIST_LIMIT = 100;

const ALLOWED_ISSUANCE_STATUSES = new Set([
  "issuing",
  "submitted",
  "in_evaluation",
  "impediments",
  "issued",
  "rejected",
  "expired",
  "error",
]);

const ALLOWED_MODALITIES = new Set(["individual", "convenio", "colectiva"]);

export async function executeListOpsIssuances(
  issuanceModel: Model<SuraPolicyIssuanceDocument>,
  filters: {
    status?: string;
    modality?: string;
    limit?: number;
  },
): Promise<Record<string, unknown>[]> {
  const query: Record<string, unknown> = {};
  if (filters.status && ALLOWED_ISSUANCE_STATUSES.has(filters.status)) {
    query.status = filters.status;
  }
  if (filters.modality && ALLOWED_MODALITIES.has(filters.modality)) {
    query.modality = filters.modality;
  }
  const safeLimit = Math.min(Math.max(1, filters.limit ?? 50), MAX_LIST_LIMIT);
  const rows = await issuanceModel
    .find(query)
    .sort({ createdAt: -1 })
    .limit(safeLimit);
  return rows.map((r) => r.toJSON() as unknown as Record<string, unknown>);
}

export async function executeAddInternalNote(
  issuanceModel: Model<SuraPolicyIssuanceDocument>,
  issuanceId: string,
  authorId: string,
  authorName: string,
  note: string,
): Promise<Record<string, unknown>> {
  if (!Types.ObjectId.isValid(issuanceId)) {
    throw new BadRequestException("Identificador de expedición inválido.");
  }
  const updated = await issuanceModel.findByIdAndUpdate(
    issuanceId,
    {
      $push: {
        internalNotes: {
          authorId,
          authorName: authorName.trim().slice(0, 120) || "Staff BSKMT",
          note: note.trim(),
          createdAt: new Date(),
        },
      },
    },
    { new: true },
  );
  if (!updated) {
    throw new NotFoundException("Expedición SURA no encontrada.");
  }
  return updated.toJSON() as unknown as Record<string, unknown>;
}

export async function executeAssignGestor(
  issuanceModel: Model<SuraPolicyIssuanceDocument>,
  issuanceId: string,
  gestorUserId: string | null,
): Promise<Record<string, unknown>> {
  if (!Types.ObjectId.isValid(issuanceId)) {
    throw new BadRequestException("Identificador de expedición inválido.");
  }
  const updated = await issuanceModel.findByIdAndUpdate(
    issuanceId,
    { $set: { assignedGestorId: gestorUserId } },
    { new: true },
  );
  if (!updated) {
    throw new NotFoundException("Expedición SURA no encontrada.");
  }
  return updated.toJSON() as unknown as Record<string, unknown>;
}

export async function executeGetAdminMetrics(
  quoteModel: Model<SuraQuoteDocument>,
  issuanceModel: Model<SuraPolicyIssuanceDocument>,
): Promise<Record<string, unknown>> {
  const [totalQuotes, quotesByModality, issuancesByStatus, recentQuotes] =
    await Promise.all([
      quoteModel.countDocuments(),
      quoteModel.aggregate<{ _id: string; count: number }>([
        { $group: { _id: "$modality", count: { $sum: 1 } } },
      ]),
      issuanceModel.aggregate<{
        _id: string;
        count: number;
        totalPremium: number;
      }>([
        {
          $group: {
            _id: "$status",
            count: { $sum: 1 },
            totalPremium: { $sum: "$totalPremium" },
          },
        },
      ]),
      quoteModel.find().sort({ createdAt: -1 }).limit(20),
    ]);

  const statusCounts: Record<string, number> = {};
  let totalIssuances = 0;
  let issuedPremiumVolume = 0;
  for (const row of issuancesByStatus) {
    statusCounts[row._id] = row.count;
    totalIssuances += row.count;
    if (row._id === "issued") {
      issuedPremiumVolume = row.totalPremium;
    }
  }

  const modalityCounts: Record<string, number> = {
    individual: 0,
    convenio: 0,
    colectiva: 0,
  };
  for (const row of quotesByModality) {
    if (row._id in modalityCounts) {
      modalityCounts[row._id] = row.count;
    }
  }

  return {
    totalQuotes,
    totalIssuances,
    issuedCount: statusCounts.issued ?? 0,
    impedimentsCount: statusCounts.impediments ?? 0,
    inEvaluationCount:
      (statusCounts.submitted ?? 0) + (statusCounts.in_evaluation ?? 0),
    issuedPremiumVolume,
    conversionRatePercent:
      totalQuotes > 0
        ? Number((((statusCounts.issued ?? 0) / totalQuotes) * 100).toFixed(1))
        : 0,
    byStatus: statusCounts,
    byModality: modalityCounts,
    recentQuotes: recentQuotes.map((q) => ({
      id: String(q._id),
      userId: q.userId,
      modality: q.modality,
      status: q.status,
      plate: q.vehicleSnapshot?.plate ?? null,
      city: q.vehicleSnapshot?.circulationCityName ?? null,
      plansCount: q.plans.filter((p) => p.isSuccess).length,
      createdAt: q.createdAt,
    })),
  };
}
