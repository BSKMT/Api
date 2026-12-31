import { ForbiddenException } from "@nestjs/common";
import type {
  ConvoySosDto,
  UpdateConvoyPositionDto,
} from "./dto/telemetry.dto";
import { signConvoyEdgeToken } from "./telemetry-token.helper";
import {
  filterFreshPositions,
  isGroupExpired,
  normalizeConvoyCode,
  resolveInternalEdgeSecret,
  toPublicConvoyPosition,
  type ConvoyServiceDeps,
  type TelemetryActor,
} from "./telemetry-convoy.helpers";

export async function updateUserConvoyPosition(
  deps: Pick<ConvoyServiceDeps, "convoyModel" | "birdRealtime">,
  actor: TelemetryActor,
  rawCode: string,
  dto: UpdateConvoyPositionDto,
) {
  const code = normalizeConvoyCode(rawCode);
  const group = await deps.convoyModel.findOne({
    code,
    isActive: true,
    "members.userId": actor.userId,
  });
  if (!group) {
    throw new ForbiddenException("No perteneces a este convoy activo");
  }

  const now = new Date();
  if (isGroupExpired(group.lastActivityAt, now.getTime())) {
    group.isActive = false;
    await group.save();
    throw new ForbiddenException("Este convoy ha expirado por inactividad");
  }

  const member = group.members.find((m) => m.userId === actor.userId)!;
  const isAnonymous =
    dto.isAnonymous !== undefined
      ? Boolean(dto.isAnonymous)
      : Boolean(member.isAnonymous);
  if (member.isAnonymous !== isAnonymous) {
    member.isAnonymous = isAnonymous;
    group.markModified("members");
  }

  const posEntry = toPublicConvoyPosition({
    userId: actor.userId,
    displayName: member.displayName,
    role: member.role,
    motorcycleName: member.motorcycleName,
    lat: dto.lat,
    lng: dto.lng,
    speedKmh: dto.speedKmh ?? 0,
    bearing: dto.bearing ?? 0,
    leanAngleDeg: dto.leanAngleDeg ?? 0,
    isTalking: Boolean(dto.isTalking),
    isSos: false,
    isAnonymous,
    updatedAt: now,
  });

  const freshOthers = filterFreshPositions(
    group.livePositions.filter((p) => p.userId !== actor.userId),
    now.getTime(),
  );
  group.livePositions = [...freshOthers, posEntry];
  group.lastActivityAt = now;
  group.markModified("livePositions");
  await group.save();

  void deps.birdRealtime?.publishToChannel(
    `presence-convoy-${code}`,
    "rider.position",
    posEntry,
  );

  return {
    code,
    livePositions: group.livePositions.map(toPublicConvoyPosition),
    memberCount: group.members.length,
  };
}

export async function broadcastUserConvoySos(
  deps: Pick<ConvoyServiceDeps, "convoyModel" | "birdRealtime" | "logger">,
  actor: TelemetryActor,
  rawCode: string,
  dto: ConvoySosDto,
) {
  const code = normalizeConvoyCode(rawCode);
  const group = await deps.convoyModel.findOne({
    code,
    isActive: true,
    "members.userId": actor.userId,
  });
  if (!group) {
    throw new ForbiddenException("No perteneces a este convoy activo");
  }

  const now = new Date();
  if (isGroupExpired(group.lastActivityAt, now.getTime())) {
    group.isActive = false;
    await group.save();
    throw new ForbiddenException("Este convoy ha expirado por inactividad");
  }

  const member = group.members.find((m) => m.userId === actor.userId)!;
  const displayName = member.isAnonymous
    ? "Piloto Anónimo"
    : member.displayName;
  const motorcycleName = member.isAnonymous
    ? "Motocicleta"
    : member.motorcycleName;
  const sosPayload = {
    code,
    userId: actor.userId,
    displayName,
    motorcycleName,
    lat: dto.lat,
    lng: dto.lng,
    message:
      dto.message?.trim() ||
      "¡SOS ACTIVADO! Piloto requiere asistencia inmediata en ruta.",
    timestamp: now.getTime(),
  };

  // Flag rider's live position as SOS
  const freshOthers = filterFreshPositions(
    group.livePositions.filter((p) => p.userId !== actor.userId),
    now.getTime(),
  );
  group.livePositions = [
    ...freshOthers,
    {
      userId: actor.userId,
      displayName,
      role: member.role,
      motorcycleName,
      lat: dto.lat,
      lng: dto.lng,
      speedKmh: 0,
      bearing: 0,
      leanAngleDeg: 0,
      isTalking: false,
      isSos: true,
      isAnonymous: false,
      updatedAt: now,
    },
  ];
  group.markModified("livePositions");
  await group.save();

  void deps.birdRealtime?.publishToChannel(
    `presence-convoy-${code}`,
    "convoy.sos",
    sosPayload,
  );

  deps.logger.warn(
    `Convoy SOS dispatched in ${code} by userId=${actor.userId}`,
  );

  return { dispatched: true, alert: sosPayload };
}

export async function mintUserIntercomEdgeToken(
  deps: Pick<ConvoyServiceDeps, "convoyModel" | "configService">,
  actor: TelemetryActor,
  rawCode: string,
) {
  const code = normalizeConvoyCode(rawCode);
  const group = await deps.convoyModel
    .findOne({ code, isActive: true, "members.userId": actor.userId })
    .lean();
  if (!group || isGroupExpired(group.lastActivityAt, Date.now())) {
    throw new ForbiddenException(
      "Debes unirte a un convoy activo antes de conectar al intercomunicador",
    );
  }

  const member = group.members.find((m) => m.userId === actor.userId)!;
  // SEC-11: Strictly use dedicated INTERNAL_EDGE_SECRET (never fall back to BETTER_AUTH_SECRET).
  const edgeSecret = resolveInternalEdgeSecret(deps.configService);

  const { token, expiresAt } = signConvoyEdgeToken(
    {
      code,
      uid: actor.userId,
      name: member.displayName,
      role: member.role,
      moto: member.motorcycleName,
      anon: Boolean(member.isAnonymous),
    },
    edgeSecret,
  );

  return {
    code,
    wsUrl: `wss://edge.bskmt.com/convoy/${encodeURIComponent(code)}/ws`,
    token,
    expiresAt,
    realtimeChannel: `presence-convoy-${code}`,
  };
}
