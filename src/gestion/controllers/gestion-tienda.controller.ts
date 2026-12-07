import {
  Controller,
  Get,
  Post,
  Put,
  Patch,
  Body,
  Param,
  Query,
  Req,
  Optional,
  UseGuards,
  HttpCode,
  HttpStatus,
  NotFoundException,
  BadRequestException,
} from "@nestjs/common";
import type { Request } from "express";
import { InjectModel } from "@nestjs/mongoose";
import { Model } from "mongoose";
import { SessionGuard } from "../../auth/session.guard";
import { GestionGuard } from "../../common/guards/gestion.guard";
import { RequireSubroles } from "../../common/decorators/subroles.decorator";
import { UserSubrole } from "../../users/schemas/user.schema";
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

interface AuthenticatedGestionRequest extends Request {
  user: {
    userId: string;
    email?: string;
    role?: string;
    subrol?: string | null;
  };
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
  ) {}

  @Get("orders")
  async listOrders(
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
    const branchIdStr = ensureString(branchId);
    if (branchIdStr?.trim()) {
      filter.branchId = branchIdStr.trim();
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

    return { orders };
  }

  @Post("orders/:id/dispatch")
  @Put("orders/:id/dispatch")
  @Patch("orders/:id/dispatch")
  @HttpCode(HttpStatus.OK)
  async dispatchOrder(
    @Param("id", ParseObjectIdPipe) id: string,
    @Body() dto: DispatchOrderDto,
    @Req() req: AuthenticatedGestionRequest,
  ) {
    const cleanTracking = dto.trackingNumber.trim();
    // AUD-L01: Atomic state transition PAID -> SHIPPED
    const order = await this.orderModel.findOneAndUpdate(
      { _id: id, status: OrderStatus.PAID },
      { $set: { status: OrderStatus.SHIPPED, trackingNumber: cleanTracking } },
      { new: true },
    );

    if (!order) {
      const existing = await this.orderModel.findById(id).lean();
      if (!existing) {
        throw new NotFoundException("Orden no encontrada");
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

    return {
      success: true,
      message: "Orden despachada y número de guía asignado",
      order,
    };
  }

  @Post("orders/:id/deliver")
  @Put("orders/:id/deliver")
  @Patch("orders/:id/deliver")
  @HttpCode(HttpStatus.OK)
  async deliverOrder(
    @Param("id", ParseObjectIdPipe) id: string,
    @Req() req: AuthenticatedGestionRequest,
  ) {
    // AUD-L01: Atomic state transition SHIPPED -> DELIVERED
    const order = await this.orderModel.findOneAndUpdate(
      { _id: id, status: OrderStatus.SHIPPED },
      { $set: { status: OrderStatus.DELIVERED } },
      { new: true },
    );

    if (!order) {
      const existing = await this.orderModel.findById(id).lean();
      if (!existing) {
        throw new NotFoundException("Orden no encontrada");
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

    return {
      success: true,
      message: "Orden marcada como entregada",
      order,
    };
  }

  @Post("orders/:id/pickup-complete")
  @Put("orders/:id/pickup-complete")
  @Patch("orders/:id/pickup-complete")
  @HttpCode(HttpStatus.OK)
  async completePickupOrder(
    @Param("id", ParseObjectIdPipe) id: string,
    @Req() req: AuthenticatedGestionRequest,
  ) {
    const order = await this.orderModel.findOneAndUpdate(
      {
        _id: id,
        status: OrderStatus.PAID,
        fulfillmentType: OrderFulfillmentType.PICKUP,
      },
      {
        $set: {
          status: OrderStatus.DELIVERED,
          trackingNumber: "ENTREGA-PRESENCIAL-SUCURSAL",
        },
      },
      { new: true },
    );

    if (!order) {
      const existing = await this.orderModel.findById(id).lean();
      if (!existing) {
        throw new NotFoundException("Orden no encontrada");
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

    return {
      success: true,
      message: "Entrega presencial en sucursal confirmada",
      order,
    };
  }
}
