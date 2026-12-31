import { BadRequestException, NotFoundException } from "@nestjs/common";
import type { Model } from "mongoose";
import type { ConvoyGroupDocument } from "./schemas/convoy-group.schema";
import type {
  CreateConvoyGroupDto,
  JoinConvoyGroupDto,
} from "./dto/telemetry.dto";
import {
  CONVOY_INACTIVITY_TTL_MS,
  MAX_ACTIVE_CONVOYS_PER_USER,
  MAX_CONVOY_MEMBERS,
  enforceFailedJoinBackoff,
  evictRiderFromEdge,
  filterFreshPositions,
  generateHighEntropyConvoyCode,
  isGroupExpired,
  normalizeConvoyCode,
  recordFailedJoinAttempt,
  toPublicConvoyMember,
  type ConvoyServiceDeps,
  type TelemetryActor,
} from "./telemetry-convoy.helpers";

export async function listUserConvoyGroups(
  convoyModel: Model<ConvoyGroupDocument>,
  userId: string,
) {
  const nowMs = Date.now();
  const minActiveDate = new Date(nowMs - CONVOY_INACTIVITY_TTL_MS);
  const groups = await convoyModel
    .find({
      "members.userId": userId,
      isActive: true,
      lastActivityAt: { $gte: minActiveDate },
    })
    .sort({ lastActivityAt: -1 })
    .limit(50)
    .lean();

  return groups.map((g) => {
    const myMember = g.members.find((m) => m.userId === userId);
    const freshPositions = filterFreshPositions(g.livePositions, nowMs);
    return {
      code: g.code,
      name: g.name,
      description: g.description,
      eventSlug: g.eventSlug,
      leaderUserId: g.leaderUserId,
      isLeader: g.leaderUserId === userId,
      isPinned: myMember?.pinned ?? false,
      memberCount: g.members.length,
      activeRidersCount: freshPositions.length,
      members: g.members.map((m) => toPublicConvoyMember(m, userId)),
      livePositions: freshPositions,
      lastActivityAt: g.lastActivityAt,
    };
  });
}

export async function createUserConvoyGroup(
  convoyModel: Model<ConvoyGroupDocument>,
  actor: TelemetryActor,
  dto: CreateConvoyGroupDto,
) {
  const activeOwnedCount = await convoyModel.countDocuments({
    leaderUserId: actor.userId,
    isActive: true,
  });
  if (activeOwnedCount >= MAX_ACTIVE_CONVOYS_PER_USER) {
    throw new BadRequestException(
      `Has alcanzado el máximo de ${MAX_ACTIVE_CONVOYS_PER_USER} caravanas activas.`,
    );
  }

  let code = generateHighEntropyConvoyCode();
  for (let attempt = 0; attempt < 5; attempt++) {
    const exists = await convoyModel.exists({ code });
    if (!exists) break;
    code = generateHighEntropyConvoyCode();
  }

  const now = new Date();
  const created = await convoyModel.create({
    code,
    name: dto.name.trim(),
    description: dto.description?.trim() ?? "",
    leaderUserId: actor.userId,
    eventSlug: dto.eventSlug?.trim() || null,
    isActive: true,
    lastActivityAt: now,
    members: [
      {
        userId: actor.userId,
        betterAuthId: actor.betterAuthId,
        displayName: actor.displayName,
        role: "leader",
        motorcycleName: dto.motorcycleName?.trim() || "Motocicleta BSK",
        plate: dto.plate?.trim().toUpperCase() || null,
        joinedAt: now,
        pinned: true,
        isAnonymous: Boolean(dto.isAnonymous),
      },
    ],
    livePositions: [],
  });

  return {
    code: created.code,
    name: created.name,
    description: created.description,
    eventSlug: created.eventSlug,
    leaderUserId: created.leaderUserId,
    isLeader: true,
    isPinned: true,
    memberCount: 1,
    members: created.members.map((m) => toPublicConvoyMember(m, actor.userId)),
    livePositions: [],
    realtimeChannel: `presence-convoy-${created.code}`,
  };
}

export async function joinUserConvoyGroup(
  deps: Pick<ConvoyServiceDeps, "convoyModel" | "birdRealtime" | "kvCache">,
  actor: TelemetryActor,
  dto: JoinConvoyGroupDto,
) {
  await enforceFailedJoinBackoff(deps.kvCache, actor.userId);
  const code = normalizeConvoyCode(dto.code);
  const group = await deps.convoyModel.findOne({ code, isActive: true });
  const nowMs = Date.now();
  if (!group || isGroupExpired(group.lastActivityAt, nowMs)) {
    if (group) {
      group.isActive = false;
      await group.save();
    }
    await recordFailedJoinAttempt(deps.kvCache, actor.userId);
    throw new NotFoundException(
      `No se encontró una caravana activa con el código ${code}`,
    );
  }

  const existing = group.members.find((m) => m.userId === actor.userId);
  if (!existing) {
    if (group.members.length >= MAX_CONVOY_MEMBERS) {
      throw new BadRequestException(
        `Esta caravana alcanzó el límite máximo de ${MAX_CONVOY_MEMBERS} pilotos.`,
      );
    }
    group.members.push({
      userId: actor.userId,
      betterAuthId: actor.betterAuthId,
      displayName: actor.displayName,
      role: "rider",
      motorcycleName: dto.motorcycleName?.trim() || "Motocicleta BSK",
      plate: dto.plate?.trim().toUpperCase() || null,
      joinedAt: new Date(nowMs),
      pinned: false,
      isAnonymous: Boolean(dto.isAnonymous),
    });
  } else if (dto.isAnonymous !== undefined) {
    existing.isAnonymous = Boolean(dto.isAnonymous);
    group.markModified("members");
  }
  group.lastActivityAt = new Date(nowMs);
  await group.save();

  const isAnonymous = existing
    ? Boolean(existing.isAnonymous)
    : Boolean(dto.isAnonymous);
  void deps.birdRealtime?.publishToChannel(
    `presence-convoy-${code}`,
    "rider.joined",
    {
      userId: actor.userId,
      displayName: isAnonymous ? "Piloto Anónimo" : actor.displayName,
      motorcycleName: isAnonymous
        ? "Motocicleta"
        : dto.motorcycleName?.trim() || "Motocicleta BSK",
    },
  );

  const freshPositions = filterFreshPositions(group.livePositions, nowMs);
  return {
    code: group.code,
    name: group.name,
    description: group.description,
    eventSlug: group.eventSlug,
    leaderUserId: group.leaderUserId,
    isLeader: group.leaderUserId === actor.userId,
    isPinned: existing?.pinned ?? false,
    memberCount: group.members.length,
    members: group.members.map((m) => toPublicConvoyMember(m, actor.userId)),
    livePositions: freshPositions,
    realtimeChannel: `presence-convoy-${group.code}`,
  };
}

export async function leaveUserConvoyGroup(
  deps: Pick<
    ConvoyServiceDeps,
    "convoyModel" | "configService" | "logger" | "birdRealtime"
  >,
  userId: string,
  rawCode: string,
) {
  const code = normalizeConvoyCode(rawCode);
  // SEC-06: Only active members can leave, mutate lastActivityAt, or trigger rider.left broadcasts.
  const group = await deps.convoyModel.findOne({
    code,
    isActive: true,
    "members.userId": userId,
  });
  if (!group) return { left: true };

  const nowMs = Date.now();
  const expired = isGroupExpired(group.lastActivityAt, nowMs);

  group.members = group.members.filter((m) => m.userId !== userId);
  group.livePositions = group.livePositions.filter((p) => p.userId !== userId);
  if (expired || group.members.length === 0) {
    group.isActive = false;
  } else if (group.leaderUserId === userId) {
    group.leaderUserId = group.members[0].userId;
    group.members[0].role = "leader";
  }
  if (!expired) {
    group.lastActivityAt = new Date(nowMs);
  }
  await group.save();

  if (!expired) {
    void deps.birdRealtime?.publishToChannel(
      `presence-convoy-${code}`,
      "rider.left",
      { userId },
    );
  }
  void evictRiderFromEdge(deps, code, userId);
  return { left: true };
}

export async function toggleUserPinConvoyGroup(
  convoyModel: Model<ConvoyGroupDocument>,
  userId: string,
  rawCode: string,
  pinned: boolean,
) {
  const code = normalizeConvoyCode(rawCode);
  const group = await convoyModel.findOne({
    code,
    "members.userId": userId,
  });
  if (!group) {
    throw new NotFoundException("Grupo de convoy no encontrado");
  }
  group.members = group.members.map((m) =>
    m.userId === userId ? { ...m, pinned } : m,
  );
  group.markModified("members");
  await group.save();
  return { code, pinned };
}
