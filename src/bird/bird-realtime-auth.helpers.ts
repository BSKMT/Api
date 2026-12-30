import { createHmac } from "node:crypto";
import { BadRequestException, ForbiddenException } from "@nestjs/common";
import {
  BIRD_CHANNEL_NAME_REGEX,
  BIRD_CONNECTION_ID_REGEX,
} from "./bird-realtime.dto";

function assertSafeConnectionId(connectionId: string): void {
  if (!BIRD_CONNECTION_ID_REGEX.test(connectionId)) {
    throw new BadRequestException("connection_id inválido");
  }
}

function assertSafeChannelName(channelName: string): void {
  if (!BIRD_CHANNEL_NAME_REGEX.test(channelName)) {
    throw new ForbiddenException("channel_name inválido o no autorizado");
  }
}

/**
 * Derives a presence-safe display name that never broadcasts raw email PII.
 */
export function resolveSafeRealtimeDisplayName(
  name?: string | null,
  role = "user",
): string {
  const cleaned = (name ?? "")
    .replace(/[\r\n\t]+/g, " ")
    .trim()
    .slice(0, 60);
  if (cleaned && !cleaned.includes("@")) {
    return cleaned;
  }
  return role === "admin" || role === "superadmin"
    ? "Staff BSK"
    : "Miembro BSK";
}

function hasAdminSupportPermission(
  role: string,
  perms: string[],
  hasStaffPortal: boolean,
): boolean {
  if (!hasStaffPortal) return false;
  if (role === "superadmin") return true;
  return (
    role === "admin" &&
    (perms.includes("*") ||
      perms.includes("support") ||
      perms.includes("users"))
  );
}

function canJoinAdminChannel(
  channelName: string,
  role: string,
  perms: string[],
  hasConsolePortal: boolean,
  hasStaffPortal: boolean,
): boolean {
  if (channelName === "private-admin-logistics") {
    if (!hasStaffPortal) return false;
    if (role === "superadmin") return true;
    return (
      role === "admin" &&
      (perms.includes("*") ||
        perms.includes("store") ||
        perms.includes("inventory"))
    );
  }
  if (!hasConsolePortal) return false;
  if (role === "superadmin") return true;
  return role === "admin" && (perms.includes("*") || perms.includes("support"));
}

function isPersonalUserChannel(channelName: string): boolean {
  return (
    channelName.startsWith("private-user-") ||
    channelName.startsWith("presence-user-")
  );
}

const CONVOY_CHANNEL_PATTERN = /^presence-convoy-([A-Z0-9-]{4,24})$/;

/**
 * Extracts the canonical uppercase convoy code when subscribing to a convoy
 * Bird Realtime channel. Convoy channels MUST NOT be authorized publicly —
 * callers must verify active MongoDB convoy membership before signing.
 */
export function extractConvoyChannelCode(channelName: string): string | null {
  const match = CONVOY_CHANNEL_PATTERN.exec(channelName);
  return match ? match[1] : null;
}

function isPublicPresenceChannel(channelName: string): boolean {
  return (
    channelName.startsWith("presence-event-") ||
    channelName === "presence-community" ||
    channelName === "presence-chat"
  );
}

export function assertChannelAuthorized(
  channelName: string,
  betterAuthId: string,
  userId?: string,
  role = "user",
  adminPermissions: string[] = [],
  authPortal = "standard",
): void {
  const perms = Array.isArray(adminPermissions) ? adminPermissions : [];
  const hasConsolePortal =
    authPortal === "console" || authPortal === "superadmin";
  const hasStaffPortal = authPortal === "fascia" || hasConsolePortal;

  if (isPersonalUserChannel(channelName)) {
    const channelOwner = channelName.startsWith("private-user-")
      ? channelName.slice("private-user-".length)
      : channelName.slice("presence-user-".length);
    const isOwner =
      channelOwner === betterAuthId ||
      (Boolean(userId) && channelOwner === userId);
    if (!isOwner && !hasAdminSupportPermission(role, perms, hasStaffPortal)) {
      throw new ForbiddenException(
        "No tienes autorización para unirte a este canal personal de usuario",
      );
    }
    return;
  }

  if (
    channelName.startsWith("private-admin") ||
    channelName.startsWith("presence-admin")
  ) {
    // M-12: Require explicit module permission and elevated portal session for admin realtime channels.
    if (
      !canJoinAdminChannel(
        channelName,
        role,
        perms,
        hasConsolePortal,
        hasStaffPortal,
      )
    ) {
      throw new ForbiddenException(
        "Acceso denegado a canales de administración",
      );
    }
    return;
  }

  if (isPublicPresenceChannel(channelName)) {
    return;
  }

  throw new ForbiddenException(
    `Canal no reconocido o no autorizado para suscripción: ${channelName}`,
  );
}

export function signMemberAuth(
  key: string,
  secret: string,
  connectionId: string,
  memberId: string,
  role = "user",
  displayName = "",
): { auth: string; member_data: string } {
  assertSafeConnectionId(connectionId);
  const safeName = resolveSafeRealtimeDisplayName(displayName, role);
  const memberData = JSON.stringify({
    member_id: memberId,
    member_info: { name: safeName, role },
  });

  const toSign = `${connectionId}::member::${memberData}`;
  const sig = createHmac("sha256", secret).update(toSign).digest("hex");

  return { auth: `${key}:${sig}`, member_data: memberData };
}

export function signChannelAuth(
  key: string,
  secret: string,
  connectionId: string,
  channelName: string,
  memberId?: string,
  role = "user",
  displayName = "",
): { auth: string; member_data?: string } {
  assertSafeConnectionId(connectionId);
  assertSafeChannelName(channelName);

  if (channelName.startsWith("presence-") && memberId) {
    const safeName = resolveSafeRealtimeDisplayName(displayName, role);
    const memberData = JSON.stringify({
      member_id: memberId,
      member_info: { name: safeName, role },
    });
    const toSign = `${connectionId}:${channelName}:${memberData}`;
    const sig = createHmac("sha256", secret).update(toSign).digest("hex");
    return { auth: `${key}:${sig}`, member_data: memberData };
  }

  const toSign = `${connectionId}:${channelName}`;
  const sig = createHmac("sha256", secret).update(toSign).digest("hex");
  return { auth: `${key}:${sig}` };
}
