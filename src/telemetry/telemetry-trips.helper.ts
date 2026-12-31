import { BadRequestException, NotFoundException } from "@nestjs/common";
import type { Model } from "mongoose";
import {
  TripTransportMode,
  type RiderTrip,
  type RiderTripDocument,
} from "./schemas/rider-trip.schema";
import {
  SavedPlaceCategory,
  type RiderSavedPlaceDocument,
} from "./schemas/saved-place.schema";
import type {
  SyncTripDto,
  UpdateTripDto,
  UpsertSavedPlaceDto,
} from "./dto/telemetry.dto";
import { decodePolylineToLngLat } from "./telemetry-token.helper";

export const MAX_TRIPS_PER_USER = 2_000;
export const MAX_PLACES_PER_USER = 200;

function buildTripUpdateDoc(
  userId: string,
  cleanClientId: string,
  dto: SyncTripDto,
): Record<string, unknown> {
  const decodedCoords = dto.encodedPolyline
    ? decodePolylineToLngLat(dto.encodedPolyline, 400)
    : [];
  const fallbackCoords: [number, number][] =
    decodedCoords.length >= 2
      ? decodedCoords
      : (dto.pointsSample ?? [])
          .filter(
            (p) =>
              Number.isFinite(p.lat) &&
              Number.isFinite(p.lng) &&
              p.lat >= -90 &&
              p.lat <= 90 &&
              p.lng >= -180 &&
              p.lng <= 180,
          )
          .slice(0, 400)
          .map((p) => [p.lng, p.lat]);

  const updateDoc: Record<string, unknown> = {
    userId,
    clientRideId: cleanClientId,
    motorcycleId: dto.motorcycleId ?? null,
    motorcycleLabel: dto.motorcycleLabel ?? null,
    transportMode: dto.transportMode ?? TripTransportMode.MOTORCYCLE,
    title: dto.title.trim(),
    originLabel: dto.originLabel?.trim() || null,
    destinationLabel: dto.destinationLabel?.trim() || null,
    startTimeMillis: dto.startTimeMillis,
    endTimeMillis: dto.endTimeMillis,
    distanceMeters: dto.distanceMeters,
    durationSeconds: dto.durationSeconds,
    movingDurationSeconds: dto.movingDurationSeconds ?? dto.durationSeconds,
    maxSpeedKmh: dto.maxSpeedKmh ?? 0,
    avgSpeedKmh: dto.avgSpeedKmh ?? 0,
    maxLeanAngleDeg: dto.maxLeanAngleDeg ?? 0,
    maxLeanLeftDeg: dto.maxLeanLeftDeg ?? 0,
    maxLeanRightDeg: dto.maxLeanRightDeg ?? 0,
    maxGForce: dto.maxGForce ?? 1.0,
    elevationGainMeters: dto.elevationGainMeters ?? 0,
    smoothnessScore: dto.smoothnessScore ?? 85,
    speedBands: dto.speedBands ?? {
      urbanSec: 0,
      cruiseSec: 0,
      highwaySec: 0,
      fastSec: 0,
    },
    encodedPolyline: dto.encodedPolyline ?? "",
    pointsSample: (dto.pointsSample ?? []).slice(0, 1500).map((p) => ({
      ts: p.ts,
      lat: p.lat,
      lng: p.lng,
      alt: p.alt ?? 0,
      spd: p.spd ?? 0,
      lean: p.lean ?? 0,
      pitch: p.pitch ?? 0,
      g: p.g ?? 1.0,
      brg: p.brg ?? 0,
    })),
    isAutoDetected: Boolean(dto.isAutoDetected),
    odometerSynced: Boolean(dto.odometerSynced),
    posterUrl: dto.posterUrl ?? null,
    deletedAt: null,
  };

  if (fallbackCoords.length >= 2) {
    updateDoc.geojsonRoute = {
      type: "LineString",
      coordinates: fallbackCoords,
    };
  }

  return updateDoc;
}

export async function syncUserTripsBatch(
  tripModel: Model<RiderTripDocument>,
  userId: string,
  trips: SyncTripDto[],
): Promise<string[]> {
  const syncedIds: string[] = [];
  let currentTripCount = await tripModel.countDocuments({
    userId,
    deletedAt: null,
  });

  for (const dto of trips) {
    const cleanClientId = dto.clientRideId.trim();
    if (!cleanClientId) continue;

    const existingTrip = await tripModel.exists({
      userId,
      clientRideId: cleanClientId,
      deletedAt: null,
    });
    if (!existingTrip && currentTripCount >= MAX_TRIPS_PER_USER) {
      throw new BadRequestException(
        `Has alcanzado el límite de ${MAX_TRIPS_PER_USER} recorridos guardados.`,
      );
    }

    const updateDoc = buildTripUpdateDoc(userId, cleanClientId, dto);
    await tripModel.findOneAndUpdate(
      { userId, clientRideId: cleanClientId },
      { $set: updateDoc },
      { upsert: true, new: true, setDefaultsOnInsert: true },
    );
    if (!existingTrip) {
      currentTripCount += 1;
    }
    syncedIds.push(cleanClientId);
  }

  return syncedIds;
}

export async function listUserTrips(
  tripModel: Model<RiderTripDocument>,
  userId: string,
  opts?: {
    transportMode?: string;
    motorcycleId?: string;
    limit?: number;
    includePoints?: boolean;
  },
) {
  const filter: Record<string, unknown> = { userId, deletedAt: null };
  if (
    opts?.transportMode &&
    Object.values(TripTransportMode).includes(
      opts.transportMode as TripTransportMode,
    )
  ) {
    filter.transportMode = opts.transportMode;
  }
  if (opts?.motorcycleId) {
    filter.motorcycleId = opts.motorcycleId;
  }

  const limit = Math.min(Math.max(opts?.limit ?? 150, 1), 250);
  // SEC-09: Exclude heavy arrays (`pointsSample` and `geojsonRoute`) on list queries.
  const projection = opts?.includePoints
    ? undefined
    : { pointsSample: 0, geojsonRoute: 0 };

  return tripModel
    .find(filter, projection)
    .sort({ startTimeMillis: -1 })
    .limit(limit)
    .lean<RiderTrip[]>();
}

export async function getUserTripDetail(
  tripModel: Model<RiderTripDocument>,
  userId: string,
  clientRideId: string,
) {
  const trip = await tripModel
    .findOne({ userId, clientRideId: clientRideId.trim(), deletedAt: null })
    .lean();
  if (!trip) {
    throw new NotFoundException("Recorrido no encontrado");
  }
  return trip;
}

export async function updateUserTrip(
  tripModel: Model<RiderTripDocument>,
  userId: string,
  clientRideId: string,
  dto: UpdateTripDto,
): Promise<Record<string, unknown>> {
  const patch: Record<string, unknown> = {};
  if (dto.title !== undefined) patch.title = dto.title.trim();
  if (dto.transportMode !== undefined) patch.transportMode = dto.transportMode;
  if (dto.motorcycleId !== undefined) patch.motorcycleId = dto.motorcycleId;
  if (dto.motorcycleLabel !== undefined)
    patch.motorcycleLabel = dto.motorcycleLabel;
  if (dto.originLabel !== undefined) patch.originLabel = dto.originLabel;
  if (dto.destinationLabel !== undefined)
    patch.destinationLabel = dto.destinationLabel;

  const updated = await tripModel
    .findOneAndUpdate(
      { userId, clientRideId: clientRideId.trim(), deletedAt: null },
      { $set: patch },
      { new: true, projection: { pointsSample: 0, geojsonRoute: 0 } },
    )
    .lean();
  if (!updated) {
    throw new NotFoundException("Recorrido no encontrado");
  }
  return updated;
}

export async function deleteUserTrip(
  tripModel: Model<RiderTripDocument>,
  userId: string,
  clientRideId: string,
): Promise<{ deleted: true }> {
  const res = await tripModel.findOneAndUpdate(
    { userId, clientRideId: clientRideId.trim(), deletedAt: null },
    { $set: { deletedAt: new Date() } },
  );
  if (!res) {
    throw new NotFoundException("Recorrido no encontrado");
  }
  return { deleted: true };
}

export async function listUserSavedPlaces(
  placeModel: Model<RiderSavedPlaceDocument>,
  userId: string,
) {
  return placeModel
    .find({ userId })
    .sort({ visitCount: -1, lastVisitedAt: -1 })
    .limit(MAX_PLACES_PER_USER)
    .lean();
}

export async function upsertUserSavedPlace(
  placeModel: Model<RiderSavedPlaceDocument>,
  userId: string,
  dto: UpsertSavedPlaceDto,
) {
  const cleanClientId = dto.clientId.trim();
  const existing = await placeModel.exists({
    userId,
    clientId: cleanClientId,
  });
  if (!existing) {
    const placeCount = await placeModel.countDocuments({ userId });
    if (placeCount >= MAX_PLACES_PER_USER) {
      throw new BadRequestException(
        `Has alcanzado el límite de ${MAX_PLACES_PER_USER} lugares guardados.`,
      );
    }
  }

  return placeModel
    .findOneAndUpdate(
      { userId, clientId: cleanClientId },
      {
        $set: {
          userId,
          clientId: cleanClientId,
          name: dto.name.trim(),
          address: dto.address?.trim() ?? "",
          category: dto.category ?? SavedPlaceCategory.FAVORITE,
          lat: dto.lat,
          lng: dto.lng,
          location: {
            type: "Point",
            coordinates: [dto.lng, dto.lat],
          },
          visitCount: dto.visitCount ?? 1,
          lastVisitedAt: new Date(),
          notes: dto.notes?.trim() ?? null,
        },
      },
      { upsert: true, new: true, setDefaultsOnInsert: true },
    )
    .lean();
}

export async function deleteUserSavedPlace(
  placeModel: Model<RiderSavedPlaceDocument>,
  userId: string,
  clientId: string,
): Promise<{ deleted: true }> {
  await placeModel.deleteOne({ userId, clientId: clientId.trim() });
  return { deleted: true };
}
