import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import type { Request, Response } from "express";
import { SessionGuard } from "../../auth/session.guard";
import { GestionGuard } from "../../common/guards/gestion.guard";
import { RequireSubroles } from "../../common/decorators/subroles.decorator";
import { UserRole, UserSubrole } from "../../users/schemas/user.schema";
import { LogisticsService } from "../logistics.service";
import { extractLogisticsAuditContext } from "../logistics-parcel.helpers";
import {
  AddShipmentNoteDto,
  CancelShipmentDto,
  CreateManualShipmentDto,
  PurchaseOrderLabelDto,
  QuoteShippingDto,
  SchedulePickupDto,
} from "../dto/logistics.dto";

interface AuthenticatedGestionUser {
  userId: string;
  email?: string;
  name?: string;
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

@Controller("gestion/logistics")
@UseGuards(SessionGuard, GestionGuard)
@RequireSubroles(
  UserSubrole.LIDER_TIENDA,
  UserSubrole.GESTOR_TIENDA,
  UserSubrole.LIDER_MEMBRESIAS,
  UserSubrole.GESTOR_MEMBRESIAS,
  UserSubrole.LIDER_EVENTOS,
  UserSubrole.GESTOR_EVENTOS,
  UserSubrole.LIDER_ATENCION_MIEMBRO,
)
export class GestionLogisticsController {
  constructor(private readonly logisticsService: LogisticsService) {}

  @Get("shipments")
  listShipments(
    @Req() req: AuthenticatedGestionRequest,
    @Query("status") status?: unknown,
    @Query("sourceType") sourceType?: unknown,
    @Query("branchId") branchId?: unknown,
    @Query("search") search?: unknown,
    @Query("page") page?: unknown,
    @Query("limit") limit?: unknown,
  ) {
    return this.logisticsService.listStaffShipments(
      { status, sourceType, branchId, search, page, limit },
      getEnforcedBranchId(req.user),
    );
  }

  @Get("shipments/:id")
  getShipmentDetail(
    @Req() req: AuthenticatedGestionRequest,
    @Param("id") id: string,
  ) {
    return this.logisticsService.getStaffShipmentDetail(
      id,
      getEnforcedBranchId(req.user),
    );
  }

  @Post("quote")
  @Throttle({ default: { ttl: 60_000, limit: 20 } })
  @HttpCode(HttpStatus.OK)
  quoteShipping(
    @Req() req: AuthenticatedGestionRequest,
    @Body() dto: QuoteShippingDto,
  ) {
    return this.logisticsService.quoteShipping(
      req.user.userId,
      dto,
      true,
      getEnforcedBranchId(req.user),
    );
  }

  @Post("shipments/order/:orderNumber/label")
  @Throttle({ default: { ttl: 60_000, limit: 10 } })
  @HttpCode(HttpStatus.CREATED)
  purchaseOrderLabel(
    @Req() req: AuthenticatedGestionRequest,
    @Param("orderNumber") orderNumber: string,
    @Body() dto: PurchaseOrderLabelDto,
  ) {
    return this.logisticsService.purchaseLabelForOrder(
      orderNumber,
      dto,
      req.user.userId,
      getEnforcedBranchId(req.user),
      extractLogisticsAuditContext(req),
    );
  }

  @Post("shipments/manual")
  @Throttle({ default: { ttl: 60_000, limit: 10 } })
  @HttpCode(HttpStatus.CREATED)
  createManualShipment(
    @Req() req: AuthenticatedGestionRequest,
    @Body() dto: CreateManualShipmentDto,
  ) {
    return this.logisticsService.createManualShipment(
      dto,
      req.user.userId,
      getEnforcedBranchId(req.user),
      extractLogisticsAuditContext(req),
    );
  }

  @Post("shipments/:id/refresh")
  @Throttle({ default: { ttl: 60_000, limit: 15 } })
  @HttpCode(HttpStatus.OK)
  refreshShipment(
    @Req() req: AuthenticatedGestionRequest,
    @Param("id") id: string,
  ) {
    return this.logisticsService.syncShipmentTracking(
      id,
      getEnforcedBranchId(req.user),
    );
  }

  @Get("shipments/:id/label")
  @Throttle({ default: { ttl: 60_000, limit: 20 } })
  async downloadLabelPdf(
    @Req() req: AuthenticatedGestionRequest,
    @Param("id") id: string,
    @Res() res: Response,
  ) {
    const { buffer, filename } = await this.logisticsService.getLabelPdfBuffer(
      id,
      getEnforcedBranchId(req.user),
    );
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "private, no-store");
    res.send(buffer);
  }

  @Get("shipments/:id/pickup-coverage")
  getPickupCoverage(
    @Req() req: AuthenticatedGestionRequest,
    @Param("id") id: string,
  ) {
    return this.logisticsService.getPickupCoverage(
      id,
      getEnforcedBranchId(req.user),
    );
  }

  @Post("shipments/:id/pickup")
  @Throttle({ default: { ttl: 60_000, limit: 6 } })
  @HttpCode(HttpStatus.OK)
  schedulePickup(
    @Req() req: AuthenticatedGestionRequest,
    @Param("id") id: string,
    @Body() dto: SchedulePickupDto,
  ) {
    return this.logisticsService.schedulePickup(
      id,
      dto,
      req.user.userId,
      getEnforcedBranchId(req.user),
      extractLogisticsAuditContext(req),
    );
  }

  @Post("shipments/:id/cancel")
  @Throttle({ default: { ttl: 60_000, limit: 6 } })
  @HttpCode(HttpStatus.OK)
  cancelShipment(
    @Req() req: AuthenticatedGestionRequest,
    @Param("id") id: string,
    @Body() dto: CancelShipmentDto,
  ) {
    return this.logisticsService.cancelShipment(
      id,
      dto,
      req.user.userId,
      getEnforcedBranchId(req.user),
      extractLogisticsAuditContext(req),
    );
  }

  @Post("shipments/:id/notes")
  @HttpCode(HttpStatus.OK)
  addInternalNote(
    @Req() req: AuthenticatedGestionRequest,
    @Param("id") id: string,
    @Body() dto: AddShipmentNoteDto,
  ) {
    return this.logisticsService.addInternalNote(
      id,
      dto.note,
      req.user.userId,
      req.user.name || req.user.email || "Gestor BSKMT",
      getEnforcedBranchId(req.user),
    );
  }

  @Get("catalog/packagings")
  listPackagings(@Query("q") q?: string) {
    return this.logisticsService.listCatalogPackagings(q);
  }

  @Get("catalog/consignment-notes")
  listConsignmentNotes(@Query("q") q?: string) {
    return this.logisticsService.listCatalogConsignmentNotes(q);
  }
}
