import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Put,
  Query,
  Req,
  Res,
  UseGuards,
} from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import type { Request, Response } from "express";
import { SessionGuard } from "../../auth/session.guard";
import { RolesGuard } from "../../common/guards/roles.guard";
import { SuperAdminGuard } from "../../common/guards/superadmin.guard";
import { Role, Roles } from "../../common/decorators/roles.decorator";
import { LogisticsService } from "../logistics.service";
import { SkydropxConfigService } from "../skydropx-config.service";
import { extractLogisticsAuditContext } from "../logistics-parcel.helpers";
import {
  AddShipmentNoteDto,
  CancelShipmentDto,
  CreateManualShipmentDto,
  PurchaseOrderLabelDto,
  QuoteShippingDto,
  SchedulePickupDto,
  SyncOriginTemplateDto,
  UpdateSkydropxConfigDto,
} from "../dto/logistics.dto";

interface AuthenticatedAdminRequest extends Request {
  user: {
    userId: string;
    email?: string;
    name?: string;
    role?: string;
  };
}

@Controller("admin/logistics")
@UseGuards(SessionGuard, RolesGuard)
@Roles(Role.ADMIN, Role.SUPERADMIN)
export class AdminLogisticsController {
  constructor(
    private readonly logisticsService: LogisticsService,
    private readonly skydropxConfig: SkydropxConfigService,
  ) {}

  @Get("metrics")
  getMetrics() {
    return this.logisticsService.getAdminMetrics();
  }

  @Get("carriers")
  listCarriers() {
    return this.logisticsService.listCarrierServices();
  }

  @Get("shipments")
  listShipments(
    @Query("status") status?: unknown,
    @Query("sourceType") sourceType?: unknown,
    @Query("branchId") branchId?: unknown,
    @Query("search") search?: unknown,
    @Query("page") page?: unknown,
    @Query("limit") limit?: unknown,
  ) {
    return this.logisticsService.listStaffShipments(
      { status, sourceType, branchId, search, page, limit },
      null,
    );
  }

  @Get("shipments/:id")
  getShipmentDetail(@Param("id") id: string) {
    return this.logisticsService.getStaffShipmentDetail(id, null);
  }

  @Post("quote")
  @Throttle({ default: { ttl: 60_000, limit: 25 } })
  @HttpCode(HttpStatus.OK)
  quoteShipping(
    @Req() req: AuthenticatedAdminRequest,
    @Body() dto: QuoteShippingDto,
  ) {
    return this.logisticsService.quoteShipping(req.user.userId, dto, true);
  }

  @Post("shipments/order/:orderNumber/label")
  @Throttle({ default: { ttl: 60_000, limit: 15 } })
  @HttpCode(HttpStatus.CREATED)
  purchaseOrderLabel(
    @Req() req: AuthenticatedAdminRequest,
    @Param("orderNumber") orderNumber: string,
    @Body() dto: PurchaseOrderLabelDto,
  ) {
    return this.logisticsService.purchaseLabelForOrder(
      orderNumber,
      dto,
      req.user.userId,
      null,
      extractLogisticsAuditContext(req),
    );
  }

  @Post("shipments/manual")
  @Throttle({ default: { ttl: 60_000, limit: 15 } })
  @HttpCode(HttpStatus.CREATED)
  createManualShipment(
    @Req() req: AuthenticatedAdminRequest,
    @Body() dto: CreateManualShipmentDto,
  ) {
    return this.logisticsService.createManualShipment(
      dto,
      req.user.userId,
      null,
      extractLogisticsAuditContext(req),
    );
  }

  @Post("shipments/:id/refresh")
  @Throttle({ default: { ttl: 60_000, limit: 20 } })
  @HttpCode(HttpStatus.OK)
  refreshShipment(@Param("id") id: string) {
    return this.logisticsService.syncShipmentTracking(id, null);
  }

  @Get("shipments/:id/label")
  @Throttle({ default: { ttl: 60_000, limit: 25 } })
  async downloadLabelPdf(@Param("id") id: string, @Res() res: Response) {
    const { buffer, filename } = await this.logisticsService.getLabelPdfBuffer(
      id,
      null,
    );
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "private, no-store");
    res.send(buffer);
  }

  @Get("shipments/:id/pickup-coverage")
  getPickupCoverage(@Param("id") id: string) {
    return this.logisticsService.getPickupCoverage(id, null);
  }

  @Post("shipments/:id/pickup")
  @Throttle({ default: { ttl: 60_000, limit: 10 } })
  @HttpCode(HttpStatus.OK)
  schedulePickup(
    @Req() req: AuthenticatedAdminRequest,
    @Param("id") id: string,
    @Body() dto: SchedulePickupDto,
  ) {
    return this.logisticsService.schedulePickup(
      id,
      dto,
      req.user.userId,
      null,
      extractLogisticsAuditContext(req),
    );
  }

  @Post("shipments/:id/cancel")
  @Throttle({ default: { ttl: 60_000, limit: 10 } })
  @HttpCode(HttpStatus.OK)
  cancelShipment(
    @Req() req: AuthenticatedAdminRequest,
    @Param("id") id: string,
    @Body() dto: CancelShipmentDto,
  ) {
    return this.logisticsService.cancelShipment(
      id,
      dto,
      req.user.userId,
      null,
      extractLogisticsAuditContext(req),
    );
  }

  @Post("shipments/:id/notes")
  @HttpCode(HttpStatus.OK)
  addInternalNote(
    @Req() req: AuthenticatedAdminRequest,
    @Param("id") id: string,
    @Body() dto: AddShipmentNoteDto,
  ) {
    return this.logisticsService.addInternalNote(
      id,
      dto.note,
      req.user.userId,
      req.user.name || req.user.email || "Admin BSKMT",
      null,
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

  // ── SuperAdmin Exclusive Governance (NIST CSF 2.0 PR.AA-05) ─────────

  @Get("config")
  @UseGuards(SuperAdminGuard)
  getSuperadminConfig() {
    return this.skydropxConfig.getSuperadminConfig();
  }

  @Put("config")
  @UseGuards(SuperAdminGuard)
  updateSuperadminConfig(
    @Req() req: AuthenticatedAdminRequest,
    @Body() dto: UpdateSkydropxConfigDto,
  ) {
    return this.skydropxConfig.updateSuperadminConfig(
      dto,
      req.user.userId,
      extractLogisticsAuditContext(req),
    );
  }

  @Get("diagnostics")
  @UseGuards(SuperAdminGuard)
  getDiagnostics() {
    return this.skydropxConfig.getDiagnostics();
  }

  @Post("origins/sync-branch")
  @UseGuards(SuperAdminGuard)
  @Throttle({ default: { ttl: 60_000, limit: 6 } })
  @HttpCode(HttpStatus.OK)
  syncOriginBranch(
    @Req() req: AuthenticatedAdminRequest,
    @Body() dto: SyncOriginTemplateDto,
  ) {
    return this.skydropxConfig.syncOriginBranchTemplate(
      dto.branchId,
      dto.verifyCarriers,
      req.user.userId,
      extractLogisticsAuditContext(req),
    );
  }

  @Post("reconcile")
  @UseGuards(SuperAdminGuard)
  @Throttle({ default: { ttl: 60_000, limit: 4 } })
  @HttpCode(HttpStatus.OK)
  triggerManualReconcile() {
    return this.logisticsService.sweepActiveShipments();
  }
}
