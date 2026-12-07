import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
  UseGuards,
} from "@nestjs/common";
import type { Request } from "express";
import { SessionGuard } from "../../auth/session.guard";
import { RolesGuard } from "../../common/guards/roles.guard";
import { Role, Roles } from "../../common/decorators";
import { AlegraService } from "../../alegra/alegra.service";
import { InventoryOperationsService } from "../inventory-operations.service";
import { InventorySyncService } from "../inventory-sync.service";
import {
  AdjustStockDto,
  LinkAlegraItemDto,
  TransferStockDto,
  UpdateInventorySyncConfigDto,
} from "../dto/inventory.dto";

interface AuthenticatedRequest extends Request {
  user: { userId: string; email?: string; role?: string };
}

@Controller("admin/inventory")
@UseGuards(SessionGuard, RolesGuard)
@Roles(Role.ADMIN, Role.EVENT_MANAGER)
export class AdminInventoryController {
  constructor(
    private readonly operationsService: InventoryOperationsService,
    private readonly syncService: InventorySyncService,
    private readonly alegraService: AlegraService,
  ) {}

  @Get("overview")
  async getOverview(@Query("branchId") branchId?: string) {
    return this.operationsService.getOverview(branchId);
  }

  @Get("movements")
  async listMovements(
    @Query("entityType") entityType?: string,
    @Query("entitySlug") entitySlug?: string,
    @Query("branchId") branchId?: string,
    @Query("movementType") movementType?: string,
    @Query("limit") limit?: string,
    @Query("page") page?: string,
  ) {
    return this.operationsService.listMovements({
      entityType,
      entitySlug,
      branchId,
      movementType,
      limit: limit ? Number.parseInt(limit, 10) : 50,
      page: page ? Number.parseInt(page, 10) : 1,
    });
  }

  @Get("barcode/:code")
  async findByBarcode(@Param("code") code: string) {
    return this.operationsService.findByBarcodeOrSku(code);
  }

  @Post("adjustments")
  @HttpCode(HttpStatus.OK)
  async adjustStock(
    @Req() req: AuthenticatedRequest,
    @Body() dto: AdjustStockDto,
  ) {
    return this.operationsService.adjustStock(
      dto,
      req.user.userId,
      req.user.email ?? "",
    );
  }

  @Post("transfers")
  @HttpCode(HttpStatus.OK)
  async transferStock(
    @Req() req: AuthenticatedRequest,
    @Body() dto: TransferStockDto,
  ) {
    return this.operationsService.transferStock(
      dto,
      req.user.userId,
      req.user.email ?? "",
    );
  }

  @Get("config")
  async getConfig() {
    return this.syncService.getSyncConfig();
  }

  @Put("config")
  @Patch("config")
  @Roles(Role.ADMIN)
  async updateConfig(
    @Req() req: AuthenticatedRequest,
    @Body() dto: UpdateInventorySyncConfigDto,
  ) {
    return this.syncService.updateSyncConfig(dto, req.user.userId);
  }

  @Get("alegra/status")
  async getAlegraStatus() {
    return this.syncService.getAlegraDiagnostics();
  }

  @Get("alegra/items")
  async listAlegraItems() {
    const items = await this.alegraService.listAllItems(10);
    return { items, total: items.length };
  }

  @Get("alegra/warehouses")
  async listAlegraWarehouses() {
    const warehouses = await this.alegraService.listWarehouses();
    return { warehouses, total: warehouses.length };
  }

  @Post("sync/full")
  @HttpCode(HttpStatus.OK)
  async triggerFullSync(@Req() req: AuthenticatedRequest) {
    return this.syncService.reconcileAllFromAlegra(
      `admin:${req.user.userId.slice(-6)}`,
    );
  }

  @Post("sync/product/:slug")
  @HttpCode(HttpStatus.OK)
  async syncProduct(@Param("slug") slug: string) {
    return this.syncService.syncProductToAlegra(slug);
  }

  @Post("sync/event/:slug")
  @HttpCode(HttpStatus.OK)
  async syncEvent(@Param("slug") slug: string) {
    return this.syncService.syncEventToAlegra(slug);
  }

  @Post("sync/course/:slug")
  @HttpCode(HttpStatus.OK)
  async syncCourse(@Param("slug") slug: string) {
    return this.syncService.syncCourseToAlegra(slug);
  }

  @Post("link")
  @HttpCode(HttpStatus.OK)
  async linkAlegraItem(@Body() dto: LinkAlegraItemDto) {
    return this.syncService.linkAlegraItem(dto);
  }
}
