import {
  All,
  Controller,
  ForbiddenException,
  Get,
  Body,
  Param,
  Query,
  Req,
  Optional,
  UseGuards,
  HttpCode,
  HttpStatus,
  MethodNotAllowedException,
  NotFoundException,
  BadRequestException,
} from "@nestjs/common";
import type { Request } from "express";
import { InjectModel } from "@nestjs/mongoose";
import { Model } from "mongoose";
import { SessionGuard } from "../../auth/session.guard";
import { GestionGuard } from "../../common/guards/gestion.guard";
import { RequireSubroles } from "../../common/decorators/subroles.decorator";
import { UserRole, UserSubrole } from "../../users/schemas/user.schema";
import { IsString, MinLength, MaxLength, Matches } from "class-validator";
import { Transform } from "class-transformer";
import {
  Order,
  OrderDocument,
  OrderFulfillmentType,
  OrderStatus,
} from "../../shop/schemas/order.schema";
import { ParseObjectIdPipe } from "../../common/pipes/parse-object-id.pipe";
import { ensureString } from "../../common/utils/sanitize-query.util";
import {
  SecurityAuditService,
  AuditSeverity,
} from "../../common/audit/security-audit.service";
import { LogisticsService } from "../../logistics/logistics.service";

interface AuthenticatedGestionUser {
  userId: string;
  email?: string;
  role?: string;
  subrol?: string | null;
  adminPermissions?: string[];
  assignedBranchId?: string | null;
}

interface AuthenticatedGestionRequest extends Request {
  user: AuthenticatedGestionUser;
}

function getEnforcedBranchId(user?: AuthenticatedGestionUser): string | null {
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

function assertWriteMethod(method?: string): void {
  if (method !== "POST" && method !== "PUT" && method !== "PATCH") {
    throw new MethodNotAllowedException(
      "Only POST, PUT and PATCH are supported",
    );
  }
}

class DispatchOrderDto {
  @Transform(({ value }: { value: unknown }) =>
    typeof value === "string" ? value.trim() : value,
  )
  @IsString()
  @MinLength(2)
  @MaxLength(100)
  @Matches(/^[A-Za-z0-9._\-\s/#]{2,100}$/, {
    message: "El número de guía contiene caracteres inválidos",
  })
  trackingNumber!: string;
}

@Controller("gestion/tienda")
@UseGuards(SessionGuard, GestionGuard)
@RequireSubroles(UserSubrole.LIDER_TIENDA, UserSubrole.GESTOR_TIENDA)
export class GestionTiendaController {
  constructor(
    @InjectModel(Order.name)
    private readonly orderModel: Model<OrderDocument>,
    @Optional() private readonly securityAudit?: SecurityAuditService,
    @Optional() private readonly logisticsService?: LogisticsService,
  ) {}

  @Get("orders")
  async listOrders(
    @Req() req: AuthenticatedGestionRequest,
    @Query("status") status?: unknown,
    @Query("branchId") branchId?: unknown,
    @Query("fulfillmentType") fulfillmentType?: unknown,
  ) {
    const filter: Record<string, unknown> = {};
    const statusStr = ensureString(status);
    if (statusStr) {
      const cleanStatus = statusStr.trim().toUpperCase();
      if (Object.values(OrderStatus).includes(cleanStatus as OrderStatus)) {
        filter.status = cleanStatus;
      }
    }
    const enforcedBranch = getEnforcedBranchId(req.user);
    const branchIdStr = ensureString(branchId)?.trim();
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
    const fulfillmentStr = ensureString(fulfillmentType);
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

    const orders = await this.orderModel
      .find(filter)
      .sort({ createdAt: -1 })
      .limit(100)
      .lean();

    // PR.DS-01: Minimize residential PII — expose shippingAddress only on active SHIPPING orders (PAID/SHIPPED).
    const sanitizedOrders = orders.map((order) => {
      const needsAddress =
        (order.fulfillmentType ?? OrderFulfillmentType.SHIPPING) ===
          OrderFulfillmentType.SHIPPING &&
        (order.status === OrderStatus.PAID ||
          order.status === OrderStatus.SHIPPED);
      return needsAddress ? order : { ...order, shippingAddress: null };
    });

    return { orders: sanitizedOrders };
  }

  @All("orders/:id/dispatch")
  @HttpCode(HttpStatus.OK)
  async dispatchOrder(
    @Param("id", ParseObjectIdPipe) id: string,
    @Body() dto: DispatchOrderDto,
    @Req() req: AuthenticatedGestionRequest,
  ) {
    assertWriteMethod(req.method);
    const cleanTracking = dto.trackingNumber.trim();
    const enforcedBranch = getEnforcedBranchId(req.user);
    const matchFilter: Record<string, unknown> = {
      _id: id,
      status: OrderStatus.PAID,
      fulfillmentType: { $ne: OrderFulfillmentType.PICKUP },
    };
    if (enforcedBranch) {
      matchFilter.branchId = enforcedBranch;
    }

    // AUD-L01: Atomic state transition PAID -> SHIPPED
    const order = await this.orderModel
      .findOneAndUpdate(
        matchFilter,
        {
          $set: { status: OrderStatus.SHIPPED, trackingNumber: cleanTracking },
        },
        { returnDocument: "after" },
      )
      .lean();

    if (!order) {
      const existing = await this.orderModel.findById(id).lean();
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

    void this.securityAudit?.recordEvent({
      requestId:
        (req.headers?.["x-request-id"] as string | undefined) ||
        "shop-dispatch",
      eventType: "SHOP_ORDER_DISPATCHED",
      severity: AuditSeverity.INFO,
      clientIp: req.ip || "unknown",
      method: req.method || "POST",
      path: req.originalUrl || `/api/gestion/tienda/orders/${id}/dispatch`,
      statusCode: HttpStatus.OK,
      userId: req.user?.userId,
      userAgent: req.headers?.["user-agent"] ?? null,
      details: { orderId: id, orderNumber: order.orderNumber },
    });

    if (order.userId) {
      void this.logisticsService
        ?.notifyManualOrderTransition({
          userId: order.userId,
          orderNumber: order.orderNumber,
          status: OrderStatus.SHIPPED,
          trackingNumber: cleanTracking,
        })
        .catch(() => {});
    }

    return {
      success: true,
      message: "Orden despachada y número de guía asignado",
      order: {
        _id: order._id,
        orderNumber: order.orderNumber,
        status: order.status,
        fulfillmentType: order.fulfillmentType,
        branchId: order.branchId ?? null,
        branchName: order.branchName ?? null,
        trackingNumber: order.trackingNumber ?? null,
        total: order.total,
        shippingAddress: order.shippingAddress ?? null,
        updatedAt: (order as { updatedAt?: Date }).updatedAt ?? null,
      },
    };
  }

  @All("orders/:id/deliver")
  @HttpCode(HttpStatus.OK)
  async deliverOrder(
    @Param("id", ParseObjectIdPipe) id: string,
    @Req() req: AuthenticatedGestionRequest,
  ) {
    assertWriteMethod(req.method);
    const enforcedBranch = getEnforcedBranchId(req.user);
    const matchFilter: Record<string, unknown> = {
      _id: id,
      status: OrderStatus.SHIPPED,
    };
    if (enforcedBranch) {
      matchFilter.branchId = enforcedBranch;
    }

    // AUD-L01: Atomic state transition SHIPPED -> DELIVERED
    const order = await this.orderModel
      .findOneAndUpdate(
        matchFilter,
        { $set: { status: OrderStatus.DELIVERED } },
        { returnDocument: "after" },
      )
      .lean();

    if (!order) {
      const existing = await this.orderModel.findById(id).lean();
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

    void this.securityAudit?.recordEvent({
      requestId:
        (req.headers?.["x-request-id"] as string | undefined) || "shop-deliver",
      eventType: "SHOP_ORDER_DELIVERED",
      severity: AuditSeverity.INFO,
      clientIp: req.ip || "unknown",
      method: req.method || "POST",
      path: req.originalUrl || `/api/gestion/tienda/orders/${id}/deliver`,
      statusCode: HttpStatus.OK,
      userId: req.user?.userId,
      userAgent: req.headers?.["user-agent"] ?? null,
      details: { orderId: id, orderNumber: order.orderNumber },
    });

    if (order.userId) {
      void this.logisticsService
        ?.notifyManualOrderTransition({
          userId: order.userId,
          orderNumber: order.orderNumber,
          status: OrderStatus.DELIVERED,
          trackingNumber: order.trackingNumber ?? null,
        })
        .catch(() => {});
    }

    return {
      success: true,
      message: "Orden marcada como entregada",
      order: {
        _id: order._id,
        orderNumber: order.orderNumber,
        status: order.status,
        fulfillmentType: order.fulfillmentType,
        branchId: order.branchId ?? null,
        branchName: order.branchName ?? null,
        trackingNumber: order.trackingNumber ?? null,
        total: order.total,
        shippingAddress: null,
        updatedAt: (order as { updatedAt?: Date }).updatedAt ?? null,
      },
    };
  }

  @All("orders/:id/pickup-complete")
  @HttpCode(HttpStatus.OK)
  async completePickupOrder(
    @Param("id", ParseObjectIdPipe) id: string,
    @Req() req: AuthenticatedGestionRequest,
  ) {
    assertWriteMethod(req.method);
    const enforcedBranch = getEnforcedBranchId(req.user);
    const matchFilter: Record<string, unknown> = {
      _id: id,
      status: OrderStatus.PAID,
      fulfillmentType: OrderFulfillmentType.PICKUP,
    };
    if (enforcedBranch) {
      matchFilter.branchId = enforcedBranch;
    }

    const order = await this.orderModel
      .findOneAndUpdate(
        matchFilter,
        {
          $set: {
            status: OrderStatus.DELIVERED,
            trackingNumber: "ENTREGA-PRESENCIAL-SUCURSAL",
          },
        },
        { returnDocument: "after" },
      )
      .lean();

    if (!order) {
      const existing = await this.orderModel.findById(id).lean();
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

    void this.securityAudit?.recordEvent({
      requestId:
        (req.headers?.["x-request-id"] as string | undefined) ||
        "shop-pickup-complete",
      eventType: "SHOP_ORDER_PICKUP_DELIVERED",
      severity: AuditSeverity.INFO,
      clientIp: req.ip || "unknown",
      method: req.method || "POST",
      path:
        req.originalUrl || `/api/gestion/tienda/orders/${id}/pickup-complete`,
      statusCode: HttpStatus.OK,
      userId: req.user?.userId,
      userAgent: req.headers?.["user-agent"] ?? null,
      details: {
        orderId: id,
        orderNumber: order.orderNumber,
        branchId: order.branchId ?? null,
      },
    });

    if (order.userId) {
      void this.logisticsService
        ?.notifyManualOrderTransition({
          userId: order.userId,
          orderNumber: order.orderNumber,
          status: OrderStatus.DELIVERED,
          trackingNumber: order.trackingNumber ?? null,
          isPickup: true,
        })
        .catch(() => {});
    }

    return {
      success: true,
      message: "Entrega presencial en sucursal confirmada",
      order: {
        _id: order._id,
        orderNumber: order.orderNumber,
        status: order.status,
        fulfillmentType: order.fulfillmentType,
        branchId: order.branchId ?? null,
        branchName: order.branchName ?? null,
        trackingNumber: order.trackingNumber ?? null,
        total: order.total,
        shippingAddress: null,
        updatedAt: (order as { updatedAt?: Date }).updatedAt ?? null,
      },
    };
  }
}
