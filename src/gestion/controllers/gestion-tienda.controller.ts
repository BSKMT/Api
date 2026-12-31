import {
  All,
  Controller,
  Get,
  Body,
  Param,
  Query,
  Req,
  Optional,
  UseGuards,
  HttpCode,
  HttpStatus,
} from "@nestjs/common";
import { InjectModel } from "@nestjs/mongoose";
import { Model } from "mongoose";
import { SessionGuard } from "../../auth/session.guard";
import { GestionGuard } from "../../common/guards/gestion.guard";
import { RequireSubroles } from "../../common/decorators/subroles.decorator";
import { UserSubrole } from "../../users/schemas/user.schema";
import {
  Order,
  OrderDocument,
  OrderFulfillmentType,
  OrderStatus,
} from "../../shop/schemas/order.schema";
import { ParseObjectIdPipe } from "../../common/pipes/parse-object-id.pipe";
import { SecurityAuditService } from "../../common/audit/security-audit.service";
import { LogisticsService } from "../../logistics/logistics.service";
import { DispatchOrderDto } from "../dto/gestion-tienda.dto";
import {
  assertWriteMethod,
  buildTiendaOrdersFilter,
  getEnforcedBranchId,
  notifyTiendaOrderTransition,
  recordTiendaOrderAudit,
  sanitizeTiendaOrders,
  serializeTiendaOrderSummary,
  throwDeliverOrderFailure,
  throwDispatchOrderFailure,
  throwPickupCompleteFailure,
  type AuthenticatedGestionRequest,
} from "../services/gestion-tienda.helpers";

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
    const filter = buildTiendaOrdersFilter(req.user, {
      status,
      branchId,
      fulfillmentType,
    });

    const orders = await this.orderModel
      .find(filter)
      .sort({ createdAt: -1 })
      .limit(100)
      .lean();

    return { orders: sanitizeTiendaOrders(orders) };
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
      throwDispatchOrderFailure(existing, enforcedBranch);
    }

    recordTiendaOrderAudit(this.securityAudit, req, {
      fallbackRequestId: "shop-dispatch",
      eventType: "SHOP_ORDER_DISPATCHED",
      fallbackPath: `/api/gestion/tienda/orders/${id}/dispatch`,
      details: { orderId: id, orderNumber: order.orderNumber },
    });

    notifyTiendaOrderTransition(this.logisticsService, order, {
      status: OrderStatus.SHIPPED,
      trackingNumber: cleanTracking,
    });

    return {
      success: true,
      message: "Orden despachada y número de guía asignado",
      order: serializeTiendaOrderSummary(order, true),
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
      throwDeliverOrderFailure(existing, enforcedBranch);
    }

    recordTiendaOrderAudit(this.securityAudit, req, {
      fallbackRequestId: "shop-deliver",
      eventType: "SHOP_ORDER_DELIVERED",
      fallbackPath: `/api/gestion/tienda/orders/${id}/deliver`,
      details: { orderId: id, orderNumber: order.orderNumber },
    });

    notifyTiendaOrderTransition(this.logisticsService, order, {
      status: OrderStatus.DELIVERED,
      trackingNumber: order.trackingNumber ?? null,
    });

    return {
      success: true,
      message: "Orden marcada como entregada",
      order: serializeTiendaOrderSummary(order, false),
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
      throwPickupCompleteFailure(existing, enforcedBranch);
    }

    recordTiendaOrderAudit(this.securityAudit, req, {
      fallbackRequestId: "shop-pickup-complete",
      eventType: "SHOP_ORDER_PICKUP_DELIVERED",
      fallbackPath: `/api/gestion/tienda/orders/${id}/pickup-complete`,
      details: {
        orderId: id,
        orderNumber: order.orderNumber,
        branchId: order.branchId ?? null,
      },
    });

    notifyTiendaOrderTransition(this.logisticsService, order, {
      status: OrderStatus.DELIVERED,
      trackingNumber: order.trackingNumber ?? null,
      isPickup: true,
    });

    return {
      success: true,
      message: "Entrega presencial en sucursal confirmada",
      order: serializeTiendaOrderSummary(order, false),
    };
  }
}
