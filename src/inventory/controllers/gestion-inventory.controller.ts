import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from "@nestjs/common";
import type { Request } from "express";
import { SessionGuard } from "../../auth/session.guard";
import { GestionGuard } from "../../common/guards/gestion.guard";
import { RequireSubroles } from "../../common/decorators/subroles.decorator";
import { UserSubrole } from "../../users/schemas/user.schema";
import { InventoryBranchesService } from "../inventory-branches.service";
import { InventoryOperationsService } from "../inventory-operations.service";
import { InventorySyncService } from "../inventory-sync.service";
import { AdjustStockDto, TransferStockDto } from "../dto/inventory.dto";

interface AuthenticatedGestionRequest extends Request {
  user: {
    userId: string;
    email?: string;
    role?: string;
    subrol?: string | null;
  };
}

@Controller("gestion/inventario")
@UseGuards(SessionGuard, GestionGuard)
@RequireSubroles(
  UserSubrole.LIDER_TIENDA,
  UserSubrole.GESTOR_TIENDA,
  UserSubrole.LIDER_EVENTOS,
  UserSubrole.LIDER_CURSOS,
  UserSubrole.GESTOR_OFICINA,
)
export class GestionInventoryController {
  constructor(
    private readonly branchesService: InventoryBranchesService,
    private readonly operationsService: InventoryOperationsService,
    private readonly syncService: InventorySyncService,
  ) {}

  @Get("branches")
  async listBranches() {
    const branches = await this.branchesService.listBranches(false);
    return { branches };
  }

  @Get("overview")
  async getOverview(@Query("branchId") branchId?: string) {
    return this.operationsService.getOverview(branchId);
  }

  @Get("barcode/:code")
  async lookupBarcode(@Param("code") code: string) {
    return this.operationsService.findByBarcodeOrSku(code);
  }

  @Get("movements")
  async listMovements(
    @Query("branchId") branchId?: string,
    @Query("entityType") entityType?: string,
    @Query("limit") limit?: string,
  ) {
    return this.operationsService.listMovements({
      branchId,
      entityType,
      limit: limit ? Number.parseInt(limit, 10) : 40,
      page: 1,
    });
  }

  @Post("adjustments")
  @RequireSubroles(UserSubrole.LIDER_TIENDA, UserSubrole.GESTOR_TIENDA)
  @HttpCode(HttpStatus.OK)
  async adjustStock(
    @Req() req: AuthenticatedGestionRequest,
    @Body() dto: AdjustStockDto,
  ) {
    return this.operationsService.adjustStock(
      dto,
      req.user.userId,
      req.user.email ?? "",
    );
  }

  @Post("transfers")
  @RequireSubroles(UserSubrole.LIDER_TIENDA, UserSubrole.GESTOR_TIENDA)
  @HttpCode(HttpStatus.OK)
  async transferStock(
    @Req() req: AuthenticatedGestionRequest,
    @Body() dto: TransferStockDto,
  ) {
    return this.operationsService.transferStock(
      dto,
      req.user.userId,
      req.user.email ?? "",
    );
  }

  @Post("sync/:entityType/:slug")
  @RequireSubroles(
    UserSubrole.LIDER_TIENDA,
    UserSubrole.GESTOR_TIENDA,
    UserSubrole.LIDER_EVENTOS,
    UserSubrole.LIDER_CURSOS,
  )
  @HttpCode(HttpStatus.OK)
  async syncEntity(
    @Param("entityType") entityType: string,
    @Param("slug") slug: string,
  ) {
    const type = entityType.trim().toLowerCase();
    if (type === "product" || type === "producto") {
      return this.syncService.syncProductToAlegra(slug);
    }
    if (type === "event" || type === "evento") {
      return this.syncService.syncEventToAlegra(slug);
    }
    if (type === "course" || type === "curso") {
      return this.syncService.syncCourseToAlegra(slug);
    }
    throw new BadRequestException(
      "Tipo de entidad inválido (usa product, event o course)",
    );
  }

  @Post("sync/full")
  @RequireSubroles(UserSubrole.LIDER_TIENDA, UserSubrole.GESTOR_TIENDA)
  @HttpCode(HttpStatus.OK)
  async triggerSync(@Req() req: AuthenticatedGestionRequest) {
    return this.syncService.reconcileAllFromAlegra(
      `gestion:${req.user.userId.slice(-6)}`,
    );
  }
}
