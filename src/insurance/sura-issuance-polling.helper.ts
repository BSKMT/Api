import { BadRequestException, Logger, NotFoundException } from "@nestjs/common";
import { Types } from "mongoose";
import type { KvCacheService } from "../kv/kv-cache.service";
import { sanitizeForLog } from "../common/utils/log-redact.util";
import type { SuraHttpClient } from "./sura-http.client";
import { mapSuraEstadoToInternalStatus } from "./sura-mappers.helper";
import { sanitizeIssuanceForMember } from "./sura-issuance-payload.helper";
import {
  handlePolicyImpedimentsTransition,
  handlePolicyIssuedTransition,
  handlePollUpstreamFailure,
  type SuraIssuancePollResult,
  type SuraIssuanceTransitionDeps,
} from "./sura-issuance-transitions.helper";
import type { SuraIssuanceStatus } from "./sura.types";

const REFRESH_COOLDOWN_SECONDS = 30;
const SWEEP_BATCH_LIMIT = 25;

export interface SuraIssuancePollingDeps extends SuraIssuanceTransitionDeps {
  suraHttpClient: SuraHttpClient;
  kvCache: KvCacheService;
  logger: Logger;
}

export async function executePollIssuanceStatus(
  deps: SuraIssuancePollingDeps,
  issuanceId: string,
): Promise<SuraIssuancePollResult> {
  if (!Types.ObjectId.isValid(issuanceId)) {
    throw new BadRequestException("Identificador de expedición inválido.");
  }
  const issuance = await deps.issuanceModel.findById(issuanceId);
  if (!issuance) {
    throw new NotFoundException("Solicitud de expedición no encontrada.");
  }

  const terminalStatuses = new Set<SuraIssuanceStatus>([
    "issued",
    "rejected",
    "expired",
  ]);
  if (terminalStatuses.has(issuance.status)) {
    return {
      issuanceId: String(issuance._id),
      status: issuance.status,
      suraEstado: issuance.suraEstado,
      numeroJob: issuance.numeroJob,
      policyNumber: issuance.policyNumber,
      impedimentos: issuance.impedimentos,
      isTerminal: true,
      garageSynced: Boolean(issuance.garageSyncedAt),
    };
  }

  const upstream = await deps.suraHttpClient.getIssuanceStatus(
    issuance.numeroCotizacion,
  );
  const now = new Date();

  if (!upstream.ok) {
    return handlePollUpstreamFailure(
      deps.issuanceModel,
      issuance,
      upstream,
      now,
    );
  }

  const rawImpedimentos = Array.isArray(upstream.data?.impedimentos)
    ? upstream.data.impedimentos
        .map((i) => i?.descripcion?.trim() ?? "")
        .filter(Boolean)
    : [];

  const mapped = mapSuraEstadoToInternalStatus(
    upstream.data?.estado,
    rawImpedimentos,
  );
  const nextSuraEstado = upstream.data?.estado?.trim() || issuance.suraEstado;
  const nextSuraMessage =
    upstream.data?.mensaje?.trim() || issuance.suraMessage;
  const nextNumeroJob = upstream.data?.numeroJob?.trim() || issuance.numeroJob;
  const nextPolicyNumber =
    upstream.data?.numeroPoliza?.trim() || issuance.policyNumber;

  const previousDoc = await deps.issuanceModel.findOneAndUpdate(
    {
      _id: issuance._id,
      status: { $nin: ["issued", "rejected", "expired"] },
    },
    {
      $set: {
        status: mapped.status,
        suraEstado: nextSuraEstado,
        suraMessage: nextSuraMessage,
        numeroJob: nextNumeroJob,
        policyNumber: nextPolicyNumber,
        impedimentos: rawImpedimentos,
        lastPolledAt: now,
      },
      $inc: { pollAttempts: 1 },
      $push: {
        statusHistory: {
          status: mapped.status,
          suraEstado: nextSuraEstado,
          message: nextSuraMessage,
          at: now,
        },
      },
    },
    { new: false },
  );

  if (!previousDoc) {
    const latest = await deps.issuanceModel.findById(issuance._id);
    return {
      issuanceId: String(issuance._id),
      status: latest?.status ?? "issued",
      suraEstado: latest?.suraEstado ?? nextSuraEstado,
      numeroJob: latest?.numeroJob ?? nextNumeroJob,
      policyNumber: latest?.policyNumber ?? nextPolicyNumber,
      impedimentos: latest?.impedimentos ?? rawImpedimentos,
      isTerminal: true,
      garageSynced: Boolean(latest?.garageSyncedAt),
    };
  }

  let garageSynced = Boolean(previousDoc.garageSyncedAt);
  if (mapped.status === "issued" && previousDoc.status !== "issued") {
    garageSynced = await handlePolicyIssuedTransition(deps, {
      previousDoc,
      issuanceId,
      nextPolicyNumber,
      nextNumeroJob,
      requestId: upstream.requestId,
    });
  } else if (
    mapped.status === "impediments" &&
    previousDoc.status !== "impediments"
  ) {
    await handlePolicyImpedimentsTransition(deps, {
      previousDoc,
      issuanceId,
      impedimentsCount: rawImpedimentos.length,
      requestId: upstream.requestId,
    });
  }

  return {
    issuanceId: String(previousDoc._id),
    status: mapped.status,
    suraEstado: nextSuraEstado,
    numeroJob: nextNumeroJob,
    policyNumber: nextPolicyNumber,
    impedimentos: rawImpedimentos,
    isTerminal: mapped.isTerminal,
    garageSynced,
  };
}

export async function executeRefreshForMember(
  deps: SuraIssuancePollingDeps,
  userId: string,
  issuanceId: string,
): Promise<Record<string, unknown>> {
  if (!Types.ObjectId.isValid(issuanceId)) {
    throw new BadRequestException("Identificador de expedición inválido.");
  }
  const owned = await deps.issuanceModel.findOne({ _id: issuanceId, userId });
  if (!owned) {
    throw new NotFoundException("Expedición SURA no encontrada.");
  }

  const cooldownKey = `sura:poll:cooldown:${issuanceId}`;
  const cooling = await deps.kvCache.get<string>(cooldownKey, true);
  if (cooling) {
    return sanitizeIssuanceForMember(owned);
  }
  await deps.kvCache.set(cooldownKey, "1", REFRESH_COOLDOWN_SECONDS, true);
  await executePollIssuanceStatus(deps, issuanceId);

  const updated = await deps.issuanceModel.findOne({
    _id: issuanceId,
    userId,
  });
  return updated
    ? sanitizeIssuanceForMember(updated)
    : sanitizeIssuanceForMember(owned);
}

export async function executeSweepPendingIssuances(
  deps: SuraIssuancePollingDeps,
): Promise<{
  scanned: number;
  updated: number;
  errors: number;
}> {
  const staleThreshold = new Date(Date.now() - 10 * 60 * 1000);
  const strandedIssuingThreshold = new Date(Date.now() - 2 * 60 * 1000);
  const pending = await deps.issuanceModel
    .find({
      $or: [
        {
          status: {
            $in: ["submitted", "in_evaluation", "impediments", "error"],
          },
          $or: [
            { lastPolledAt: null },
            { lastPolledAt: { $lte: staleThreshold } },
          ],
        },
        {
          status: "issuing",
          createdAt: { $lte: strandedIssuingThreshold },
        },
      ],
    })
    .sort({ lastPolledAt: 1 })
    .limit(SWEEP_BATCH_LIMIT)
    .select("_id")
    .lean();

  let updated = 0;
  let errors = 0;
  for (const row of pending) {
    try {
      await executePollIssuanceStatus(deps, String(row._id));
      updated++;
    } catch (err: unknown) {
      errors++;
      deps.logger.warn(
        `Cron sweep error for issuance ${String(row._id)}: ${sanitizeForLog(err instanceof Error ? err.message : String(err))}`,
      );
    }
  }
  return { scanned: pending.length, updated, errors };
}
