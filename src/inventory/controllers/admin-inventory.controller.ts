import {
  All,
  Body,
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  HttpStatus,
  MethodNotAllowedException,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import type { Request } from "express";
import { SessionGuard } from "../../auth/session.guard";
import { RolesGuard } from "../../common/guards/roles.guard";
import { SuperAdminGuard } from "../../common/guards/superadmin.guard";
import { Role, Roles } from "../../common/decorators";
import { AlegraService } from "../../alegra/alegra.service";
import { InventoryOperationsService } from "../inventory-operations.service";
import { InventorySyncService } from "../inventory-sync.service";
import { InventoryEntityType } from "../schemas/inventory-movement.schema";
import { ensureString } from "../../common/utils/sanitize-query.util";
import {
  AdjustStockDto,
  LinkAlegraItemDto,
  TransferStockDto,
  UpdateInventorySyncConfigDto,
} from "../dto/inventory.dto";

interface AuthenticatedAdminUser {
  userId: string;
  email?: string;
  name?: string | null;
  role?: string;
  adminPermissions?: string[];
  assignedBranchId?: string | null;
}

interface AuthenticatedRequest extends Request {
  user: AuthenticatedAdminUser;
}

function isUnrestrictedAdmin(user: AuthenticatedAdminUser): boolean {
  if (user.role === (Role.SUPERADMIN as string)) return true;
  const perms = Array.isArray(user.adminPermissions)
    ? user.adminPermissions
    : [];
  return perms.includes("*");
}

function hasEntityPermission(
  user: AuthenticatedAdminUser,
  entityType: InventoryEntityType,
): boolean {
  if (isUnrestrictedAdmin(user)) return true;
  const perms = Array.isArray(user.adminPermissions)
    ? user.adminPermissions
    : [];
  if (perms.includes("inventory")) return true;
  if (entityType === InventoryEntityType.PRODUCT) {
    return perms.includes("store");
  }
  if (entityType === InventoryEntityType.EVENT) {
    return perms.includes("events");
  }
  return perms.includes("courses");
}

function assertEntityPermission(
  user: AuthenticatedAdminUser,
  entityType: InventoryEntityType,
): void {
  if (!hasEntityPermission(user, entityType)) {
    throw new ForbiddenException(
      "No tienes permisos administrativos asignados para operar inventario de esta entidad.",
    );
  }
}

function resolveScopedBranchId(
  user: AuthenticatedAdminUser,
  requestedBranchId?: unknown,
): string | undefined {
  const cleanRequested = ensureString(requestedBranchId)?.trim();
  if (isUnrestrictedAdmin(user)) return cleanRequested;
  const assigned = user.assignedBranchId?.trim();
  if (!assigned) return cleanRequested;
  if (cleanRequested && cleanRequested !== assigned) {
    throw new ForbiddenException(
      "Tu cuenta está restringida a su sucursal asignada.",
    );
  }
  return assigned;
}

function resolveAllowedEntityTypes(
  user: AuthenticatedAdminUser,
): InventoryEntityType[] {
  const all = [
    InventoryEntityType.PRODUCT,
    InventoryEntityType.EVENT,
    InventoryEntityType.COURSE,
  ];
  return all.filter((et) => hasEntityPermission(user, et));
}

function resolveSafeActorLabel(user: AuthenticatedAdminUser): string {
  const name = user.name?.trim();
  if (name) return name.slice(0, 120);
  return `staff:${user.userId.slice(-6)}`;
}

@Controller("admin/inventory")
@UseGuards(SessionGuard, RolesGuard)
@Roles(Role.ADMIN)
export class AdminInventoryController {
  constructor(
    private readonly operationsService: InventoryOperationsService,
    private readonly syncService: InventorySyncService,
    private readonly alegraService: AlegraService,
  ) {}

  @Get("overview")
  async getOverview(
    @Req() req: AuthenticatedRequest,
    @Query("branchId") branchId?: string,
  ) {
    const scopedBranchId = resolveScopedBranchId(req.user, branchId);
    const overview = await this.operationsService.getOverview(scopedBranchId);
    const canProducts = hasEntityPermission(
      req.user,
      InventoryEntityType.PRODUCT,
    );
    const canEvents = hasEntityPermission(req.user, InventoryEntityType.EVENT);
    const canCourses = hasEntityPermission(
      req.user,
      InventoryEntityType.COURSE,
    );
    const products = canProducts ? overview.products : [];
    const events = canEvents ? overview.events : [];
    const courses = canCourses ? overview.courses : [];
    return {
      ...overview,
      summary: {
        ...overview.summary,
        productsCount: products.length,
        eventsCount: events.length,
        coursesCount: courses.length,
      },
      products,
      events,
      courses,
    };
  }

  @Get("movements")
  async listMovements(
    @Req() req: AuthenticatedRequest,
    @Query("entityType") entityType?: unknown,
    @Query("entitySlug") entitySlug?: unknown,
    @Query("branchId") branchId?: unknown,
    @Query("movementType") movementType?: unknown,
    @Query("limit") limit?: unknown,
    @Query("page") page?: unknown,
  ) {
    const scopedBranchId = resolveScopedBranchId(req.user, branchId);
    const allowedEntityTypes = resolveAllowedEntityTypes(req.user);
    const requestedType = ensureString(entityType)?.toUpperCase();
    if (
      requestedType &&
      !allowedEntityTypes.includes(requestedType as InventoryEntityType)
    ) {
      throw new ForbiddenException(
        "No tienes permisos administrativos asignados para consultar movimientos de esta entidad.",
      );
    }
    const safeLimit = ensureString(limit);
    const safePage = ensureString(page);
    return this.operationsService.listMovements({
      entityType: requestedType,
      allowedEntityTypes,
      entitySlug: ensureString(entitySlug),
      branchId: scopedBranchId,
      movementType: ensureString(movementType),
      limit: safeLimit ? Number.parseInt(safeLimit, 10) : 50,
      page: safePage ? Number.parseInt(safePage, 10) : 1,
    });
  }

  @Get("barcode/:code")
  async findByBarcode(
    @Req() req: AuthenticatedRequest,
    @Param("code") code: string,
  ) {
    assertEntityPermission(req.user, InventoryEntityType.PRODUCT);
    const scopedBranchId = resolveScopedBranchId(req.user);
    return this.operationsService.findByBarcodeOrSku(code, scopedBranchId);
  }

  @Post("adjustments")
  @HttpCode(HttpStatus.OK)
  async adjustStock(
    @Req() req: AuthenticatedRequest,
    @Body() dto: AdjustStockDto,
  ) {
    assertEntityPermission(req.user, dto.entityType);
    const scopedBranchId = resolveScopedBranchId(req.user, dto.branchId);
    return this.operationsService.adjustStock(
      scopedBranchId ? { ...dto, branchId: scopedBranchId } : dto,
      req.user.userId,
      resolveSafeActorLabel(req.user),
    );
  }

  @Post("transfers")
  @HttpCode(HttpStatus.OK)
  async transferStock(
    @Req() req: AuthenticatedRequest,
    @Body() dto: TransferStockDto,
  ) {
    assertEntityPermission(req.user, InventoryEntityType.PRODUCT);
    resolveScopedBranchId(req.user, dto.originBranchId);
    return this.operationsService.transferStock(
      dto,
      req.user.userId,
      resolveSafeActorLabel(req.user),
    );
  }

  @Get("config")
  @UseGuards(SessionGuard, SuperAdminGuard)
  async getConfig() {
    return this.syncService.getSyncConfig();
  }

  @All("config")
  @UseGuards(SessionGuard, SuperAdminGuard)
  async updateConfig(
    @Req() req: AuthenticatedRequest,
    @Body() dto: UpdateInventorySyncConfigDto,
  ) {
    if (req.method !== "PUT" && req.method !== "PATCH") {
      throw new MethodNotAllowedException("Only PUT and PATCH are supported");
    }
    return this.syncService.updateSyncConfig(dto, req.user.userId);
  }

  @Get("alegra/status")
  async getAlegraStatus() {
    return this.syncService.getAlegraDiagnostics();
  }

  @Get("alegra/items")
  @Throttle({
    default: { ttl: 60000, limit: 5 },
    short: { ttl: 1000, limit: 1 },
    medium: { ttl: 10000, limit: 2 },
    long: { ttl: 60000, limit: 5 },
  })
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
  @Throttle({
    default: { ttl: 60000, limit: 2 },
    short: { ttl: 1000, limit: 1 },
    medium: { ttl: 10000, limit: 1 },
    long: { ttl: 60000, limit: 2 },
  })
  @HttpCode(HttpStatus.OK)
  async triggerFullSync(@Req() req: AuthenticatedRequest) {
    return this.syncService.reconcileAllFromAlegra(
      `admin:${req.user.userId.slice(-6)}`,
      req.user.userId,
    );
  }

  @Post("sync/product/:slug")
  @HttpCode(HttpStatus.OK)
  async syncProduct(
    @Req() req: AuthenticatedRequest,
    @Param("slug") slug: string,
  ) {
    assertEntityPermission(req.user, InventoryEntityType.PRODUCT);
    return this.syncService.syncProductToAlegra(slug);
  }

  @Post("sync/event/:slug")
  @HttpCode(HttpStatus.OK)
  async syncEvent(
    @Req() req: AuthenticatedRequest,
    @Param("slug") slug: string,
  ) {
    assertEntityPermission(req.user, InventoryEntityType.EVENT);
    return this.syncService.syncEventToAlegra(slug);
  }

  @Post("sync/course/:slug")
  @HttpCode(HttpStatus.OK)
  async syncCourse(
    @Req() req: AuthenticatedRequest,
    @Param("slug") slug: string,
  ) {
    assertEntityPermission(req.user, InventoryEntityType.COURSE);
    return this.syncService.syncCourseToAlegra(slug);
  }

  @Post("link")
  @HttpCode(HttpStatus.OK)
  async linkAlegraItem(
    @Req() req: AuthenticatedRequest,
    @Body() dto: LinkAlegraItemDto,
  ) {
    assertEntityPermission(req.user, dto.entityType);
    if (!isUnrestrictedAdmin(req.user) && req.user.assignedBranchId?.trim()) {
      throw new ForbiddenException(
        "Solo administradores sin restricción de sucursal pueden vincular ítems globales con Alegra.",
      );
    }
    return this.syncService.linkAlegraItem(dto, req.user.userId);
  }
}
