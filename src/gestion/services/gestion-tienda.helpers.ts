import {
  BadRequestException,
  ForbiddenException,
  HttpStatus,
  MethodNotAllowedException,
  NotFoundException,
} from "@nestjs/common";
import type { Request } from "express";
import { UserRole } from "../../users/schemas/user.schema";
import {
  Order,
  OrderFulfillmentType,
  OrderStatus,
} from "../../shop/schemas/order.schema";
import { ensureString } from "../../common/utils/sanitize-query.util";
import {
  AuditSeverity,
  SecurityAuditService,
} from "../../common/audit/security-audit.service";
import { LogisticsService } from "../../logistics/logistics.service";

export interface AuthenticatedGestionUser {
  userId: string;
  email?: string;
  role?: string;
  subrol?: string | null;
  adminPermissions?: string[];
  assignedBranchId?: string | null;
}

export interface AuthenticatedGestionRequest extends Request {
  user: AuthenticatedGestionUser;
}

export function getEnforcedBranchId(
  user?: AuthenticatedGestionUser,
): string | null {
  if (!user) return null;
  if (user.role === (UserRole.SUPERADMIN as string)) return null;
  if (
    user.role === (UserRole.ADMIN as string) &&
    Array.isArray(user.adminPermissions) &&
    user.adminPermissions.includes("*")
  ) {
    return null;
  }
  const assigned = user.assignedBranchId?.trim();
  return assigned || null;
}

export function assertWriteMethod(method?: string): void {
  if (method !== "POST" && method !== "PUT" && method !== "PATCH") {
    throw new MethodNotAllowedException(
      "Only POST, PUT and PATCH are supported",
    );
  }
}

export function buildTiendaOrdersFilter(
  user: AuthenticatedGestionUser,
  query: {
    status?: unknown;
    branchId?: unknown;
    fulfillmentType?: unknown;
  },
): Record<string, unknown> {
  const filter: Record<string, unknown> = {};
  const statusStr = ensureString(query.status);
  if (statusStr) {
    const cleanStatus = statusStr.trim().toUpperCase();
    if (Object.values(OrderStatus).includes(cleanStatus as OrderStatus)) {
      filter.status = cleanStatus;
    }
  }
  const enforcedBranch = getEnforcedBranchId(user);
  const branchIdStr = ensureString(query.branchId)?.trim();
  if (enforcedBranch) {
    if (branchIdStr && branchIdStr !== enforcedBranch) {
      throw new ForbiddenException(
        "Solo puedes consultar pedidos de tu sucursal asignada.",
      );
    }
    filter.branchId = enforcedBranch;
  } else if (branchIdStr) {
    filter.branchId = branchIdStr;
  }
  const fulfillmentStr = ensureString(query.fulfillmentType);
  if (fulfillmentStr) {
    const cleanFulfillment = fulfillmentStr.trim().toUpperCase();
    if (
      Object.values(OrderFulfillmentType).includes(
        cleanFulfillment as OrderFulfillmentType,
      )
    ) {
      filter.fulfillmentType = cleanFulfillment;
    }
  }
  return filter;
}

export function sanitizeTiendaOrders<
  T extends {
    fulfillmentType?: OrderFulfillmentType;
    status: OrderStatus;
    shippingAddress: string | null;
  },
>(orders: T[]): T[] {
  // PR.DS-01: Minimize residential PII — expose shippingAddress only on active SHIPPING orders (PAID/SHIPPED).
  return orders.map((order) => {
    const needsAddress =
      (order.fulfillmentType ?? OrderFulfillmentType.SHIPPING) ===
        OrderFulfillmentType.SHIPPING &&
      (order.status === OrderStatus.PAID ||
        order.status === OrderStatus.SHIPPED);
    return needsAddress ? order : { ...order, shippingAddress: null };
  });
}

export function serializeTiendaOrderSummary(
  order: Order & { _id?: unknown; updatedAt?: Date },
  includeShippingAddress: boolean,
) {
  return {
    _id: order._id,
    orderNumber: order.orderNumber,
    status: order.status,
    fulfillmentType: order.fulfillmentType,
    branchId: order.branchId ?? null,
    branchName: order.branchName ?? null,
    trackingNumber: order.trackingNumber ?? null,
    total: order.total,
    shippingAddress: includeShippingAddress
      ? (order.shippingAddress ?? null)
      : null,
    updatedAt: order.updatedAt ?? null,
  };
}

export function recordTiendaOrderAudit(
  securityAudit: SecurityAuditService | undefined,
  req: AuthenticatedGestionRequest,
  params: {
    fallbackRequestId: string;
    eventType: string;
    fallbackPath: string;
    details: Record<string, unknown>;
  },
): void {
  void securityAudit?.recordEvent({
    requestId:
      (req.headers?.["x-request-id"] as string | undefined) ||
      params.fallbackRequestId,
    eventType: params.eventType,
    severity: AuditSeverity.INFO,
    clientIp: req.ip || "unknown",
    method: req.method || "POST",
    path: req.originalUrl || params.fallbackPath,
    statusCode: HttpStatus.OK,
    userId: req.user?.userId,
    userAgent: req.headers?.["user-agent"] ?? null,
    details: params.details,
  });
}

export function notifyTiendaOrderTransition(
  logisticsService: LogisticsService | undefined,
  order: Pick<Order, "userId" | "orderNumber">,
  params: {
    status: OrderStatus;
    trackingNumber: string | null;
    isPickup?: boolean;
  },
): void {
  if (!order.userId) return;
  void logisticsService
    ?.notifyManualOrderTransition({
      userId: order.userId,
      orderNumber: order.orderNumber,
      status: params.status,
      trackingNumber: params.trackingNumber,
      ...(params.isPickup ? { isPickup: true } : {}),
    })
    .catch(() => {});
}

export function throwDispatchOrderFailure(
  existing: Order | null,
  enforcedBranch: string | null,
): never {
  if (!existing) {
    throw new NotFoundException("Orden no encontrada");
  }
  if (enforcedBranch && existing.branchId !== enforcedBranch) {
    throw new ForbiddenException(
      "Solo puedes despachar pedidos de tu sucursal asignada.",
    );
  }
  if (existing.fulfillmentType === OrderFulfillmentType.PICKUP) {
    throw new BadRequestException(
      "Esta orden es de recogida presencial en sucursal; utiliza la confirmación de entrega presencial.",
    );
  }
  throw new BadRequestException(
    `Solo se pueden despachar órdenes en estado PAID (estado actual: ${existing.status}).`,
  );
}

export function throwDeliverOrderFailure(
  existing: Order | null,
  enforcedBranch: string | null,
): never {
  if (!existing) {
    throw new NotFoundException("Orden no encontrada");
  }
  if (enforcedBranch && existing.branchId !== enforcedBranch) {
    throw new ForbiddenException(
      "Solo puedes gestionar pedidos de tu sucursal asignada.",
    );
  }
  throw new BadRequestException(
    `Solo se pueden marcar como entregadas órdenes en estado SHIPPED (estado actual: ${existing.status}).`,
  );
}

export function throwPickupCompleteFailure(
  existing: Order | null,
  enforcedBranch: string | null,
): never {
  if (!existing) {
    throw new NotFoundException("Orden no encontrada");
  }
  if (enforcedBranch && existing.branchId !== enforcedBranch) {
    throw new ForbiddenException(
      "Solo puedes completar entregas presenciales de tu sucursal asignada.",
    );
  }
  if (existing.fulfillmentType !== OrderFulfillmentType.PICKUP) {
    throw new BadRequestException(
      "Esta orden es de envío a domicilio; despáchala con número de guía.",
    );
  }
  throw new BadRequestException(
    `Solo se pueden entregar en sucursal órdenes en estado PAID (estado actual: ${existing.status}).`,
  );
}
