import {
  BadRequestException,
  ForbiddenException,
  Logger,
  NotFoundException,
} from "@nestjs/common";
import { UserRole, UserSubrole } from "../users/schemas/user.schema";
import {
  ArphaRequestDocument,
  ArphaRequestStatus,
  ARPHA_PRICING,
} from "./schemas/arpha-request.schema";
import { CreateArphaRequestDto } from "./dto/create-arpha-request.dto";
import { ACTIVE_ARPHA_STATUSES, isLegendMember } from "./arpha.constants";
import { MapboxService } from "../mapbox/mapbox.service";
import { maskReference } from "../common/utils/log-redact.util";

export interface ArphaCallerUser {
  userId: string;
  role?: string;
  subrol?: string | null;
  adminPermissions?: string[];
  authPortal?: string;
}

export type ArphaDynamicRates = {
  tecnica?: number;
  ruta?: number;
  emergencia?: number;
  juridica?: number;
};

export function resolveDynamicArphaAmount(
  requestType: string,
  membershipLevel: string | null,
  arphaRates?: ArphaDynamicRates,
): { isMember: boolean; amount: number } {
  const isMember = isLegendMember(membershipLevel);
  const dynamicPrice =
    arphaRates?.[requestType as keyof ArphaDynamicRates] ??
    ARPHA_PRICING[requestType] ??
    55000;
  return { isMember, amount: isMember ? 0 : dynamicPrice };
}

export async function resolveArphaLocation(
  dto: CreateArphaRequestDto,
  mapboxService: MapboxService,
): Promise<{
  location: string;
  coordinates: { lat: number; lng: number } | null;
}> {
  let finalLocation = dto.location;
  let finalCoordinates = dto.coordinates
    ? { lat: dto.coordinates.lat, lng: dto.coordinates.lng }
    : null;

  if (
    finalCoordinates &&
    (/^lat:\s*[0-9.-]+/i.test(dto.location) || dto.location.trim().length < 5)
  ) {
    const geo = await mapboxService.reverseGeocode(
      finalCoordinates.lat,
      finalCoordinates.lng,
    );
    if (geo?.full) {
      finalLocation = geo.full;
    }
  } else if (
    !finalCoordinates &&
    dto.location &&
    !/^lat:\s*[0-9.-]+/i.test(dto.location)
  ) {
    const geo = await mapboxService.forwardGeocode(dto.location);
    if (geo) {
      finalCoordinates = { lat: geo.lat, lng: geo.lng };
    }
  }

  return { location: finalLocation, coordinates: finalCoordinates };
}

export function isArphaLeaderOrAdmin(callerUser?: ArphaCallerUser): boolean {
  const hasStaffPortal =
    callerUser?.authPortal === "fascia" ||
    callerUser?.authPortal === "console" ||
    callerUser?.authPortal === "superadmin";
  const adminPerms = Array.isArray(callerUser?.adminPermissions)
    ? callerUser.adminPermissions
    : [];
  const isAuthorizedAdmin =
    callerUser?.role === UserRole.ADMIN &&
    (adminPerms.includes("*") ||
      adminPerms.includes("arpha") ||
      adminPerms.includes("events"));
  return (
    hasStaffPortal &&
    (callerUser?.role === UserRole.SUPERADMIN ||
      isAuthorizedAdmin ||
      callerUser?.subrol === UserSubrole.LIDER_ARPHA)
  );
}

export function buildArphaCancelPolicy(
  userId: string,
  requestId: string,
  callerUser?: ArphaCallerUser,
): {
  isLeaderOrAdmin: boolean;
  allowedCancelStatuses:
    { $nin: ArphaRequestStatus[] } | { $in: ArphaRequestStatus[] };
  ownershipQuery: { _id: string } | { _id: string; userId: string };
} {
  const isLeaderOrAdmin = isArphaLeaderOrAdmin(callerUser);
  const allowedCancelStatuses = isLeaderOrAdmin
    ? {
        $nin: [ArphaRequestStatus.COMPLETED, ArphaRequestStatus.CANCELLED],
      }
    : {
        $in: [ArphaRequestStatus.PENDING, ArphaRequestStatus.EN_CAMINO],
      };
  const ownershipQuery = isLeaderOrAdmin
    ? { _id: requestId }
    : { _id: requestId, userId };
  return { isLeaderOrAdmin, allowedCancelStatuses, ownershipQuery };
}

export function throwArphaCancelFailure(
  existing: ArphaRequestDocument | null,
  isLeaderOrAdmin: boolean,
): never {
  if (!existing) throw new NotFoundException("Solicitud no encontrada");
  if (
    existing.status === ArphaRequestStatus.COMPLETED ||
    existing.status === ArphaRequestStatus.CANCELLED
  ) {
    throw new BadRequestException(
      "No se puede cancelar una solicitud completada o ya cancelada",
    );
  }
  if (existing.status === ArphaRequestStatus.EN_SITIO && !isLeaderOrAdmin) {
    throw new ForbiddenException(
      "La solicitud ya se encuentra marcada en sitio. Solo un líder operativo puede cancelar este auxilio.",
    );
  }
  throw new BadRequestException("No se pudo cancelar la solicitud");
}

export function partitionArphaRequests(requests: ArphaRequestDocument[]): {
  active: ArphaRequestDocument[];
  history: ArphaRequestDocument[];
} {
  const active = requests.filter((r) =>
    (ACTIVE_ARPHA_STATUSES as readonly string[]).includes(r.status),
  );
  const history = requests.filter(
    (r) =>
      r.status === ArphaRequestStatus.COMPLETED ||
      r.status === ArphaRequestStatus.CANCELLED,
  );
  return { active, history };
}

export function validateArphaPaymentPreconditions(
  existing: ArphaRequestDocument | null,
  requestId: string,
  transactionReference: string,
  paidAmount: number | undefined,
  logger: Logger,
): "already_linked" | "proceed" {
  if (!existing) throw new NotFoundException("Solicitud no encontrada");
  if (existing.status === ArphaRequestStatus.CANCELLED) {
    throw new BadRequestException(
      "No se puede vincular un pago a una solicitud ARPHA cancelada",
    );
  }
  if (
    existing.paymentConfirmed &&
    existing.transactionReference === transactionReference
  ) {
    return "already_linked";
  }
  if (
    typeof paidAmount === "number" &&
    existing.amount > 0 &&
    paidAmount < existing.amount
  ) {
    logger.error(
      `ARPHA payment amount mismatch: id=${requestId} expected=${existing.amount} paid=${paidAmount} ref=${maskReference(transactionReference)}`,
    );
    throw new BadRequestException(
      "El monto pagado no corresponde al valor de la solicitud ARPHA",
    );
  }
  return "proceed";
}
