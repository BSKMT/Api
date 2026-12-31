import {
  BadRequestException,
  HttpException,
  HttpStatus,
  NotFoundException,
} from "@nestjs/common";
import { Types, type Model } from "mongoose";
import type { GarageMotorcycleDocument } from "../garage/schemas/garage-motorcycle.schema";
import type { SuraQuoteQuotaDocument } from "./schemas/sura-quote-quota.schema";
import type { CreateSuraQuoteDto } from "./dto/create-sura-quote.dto";

export async function resolveQuoteVehicleInput(
  motoModel: Model<GarageMotorcycleDocument>,
  userId: string,
  dto: CreateSuraQuoteDto,
): Promise<{
  motorcycleId: string | null;
  plate: string | null;
  fasecoldaCode: string | null;
  modelYear: number | null;
}> {
  let plate = dto.plate?.trim().toUpperCase() || null;
  let fasecoldaCode = dto.fasecoldaCode?.trim() || null;
  let modelYear = dto.modelYear ?? null;
  let motorcycleId: string | null = null;

  if (dto.motorcycleId) {
    if (!Types.ObjectId.isValid(dto.motorcycleId)) {
      throw new BadRequestException("Identificador de motocicleta inválido.");
    }
    const moto = await motoModel
      .findOne({ _id: dto.motorcycleId, userId })
      .lean();
    if (!moto) {
      throw new NotFoundException(
        "Motocicleta no encontrada en tu Garaje Digital.",
      );
    }
    motorcycleId = String(moto._id);
    if (!plate && moto.plate) {
      plate = moto.plate.trim().toUpperCase();
    }
    if (!fasecoldaCode && moto.fasecoldaCode) {
      fasecoldaCode = moto.fasecoldaCode.replace(/\D/g, "");
    }
    if (!modelYear && moto.year) {
      modelYear = moto.year;
    }
  }

  return { motorcycleId, plate, fasecoldaCode, modelYear };
}

export async function claimDailyQuoteLease(
  quotaModel: Model<SuraQuoteQuotaDocument>,
  userId: string,
  maxPerDay: number,
): Promise<string> {
  const now = new Date();
  const dayKey = now.toISOString().slice(0, 10);
  const leaseUntil = new Date(now.getTime() + 60_000);

  // Ensure quota row exists atomically without failing concurrent first-time requests
  try {
    await quotaModel.updateOne(
      { userId, dayKey },
      {
        $setOnInsert: {
          userId,
          dayKey,
          count: 0,
          inflightUntil: null,
          expiresAt: now,
        },
      },
      { upsert: true },
    );
  } catch {
    // Concurrent upsert race on unique (userId, dayKey) is safe to proceed
  }

  const claimed = await quotaModel.findOneAndUpdate(
    {
      userId,
      dayKey,
      count: { $lt: maxPerDay },
      $or: [{ inflightUntil: null }, { inflightUntil: { $lte: now } }],
    },
    {
      $inc: { count: 1 },
      $set: { inflightUntil: leaseUntil, expiresAt: now },
    },
    { new: true },
  );

  if (!claimed) {
    const current = await quotaModel.findOne({ userId, dayKey }).lean();
    if (current && current.count >= maxPerDay) {
      throw new HttpException(
        `Has alcanzado el límite diario de ${maxPerDay} cotizaciones SURA. Intenta nuevamente mañana.`,
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    throw new HttpException(
      "Ya tienes una cotización SURA en proceso. Espera unos segundos.",
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }

  return dayKey;
}

export async function releaseQuoteLease(
  quotaModel: Model<SuraQuoteQuotaDocument>,
  userId: string,
  dayKey: string,
): Promise<void> {
  await quotaModel.updateOne(
    { userId, dayKey },
    { $set: { inflightUntil: null } },
  );
}
