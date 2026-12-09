import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import type { Request } from "express";
import { SessionGuard } from "../../auth/session.guard";
import { GestionGuard } from "../../common/guards/gestion.guard";
import { RequireSubroles } from "../../common/decorators/subroles.decorator";
import { UserRole, UserSubrole } from "../../users/schemas/user.schema";
import { InventoryBranchesService } from "../inventory-branches.service";
import { InventoryOperationsService } from "../inventory-operations.service";
import { InventorySyncService } from "../inventory-sync.service";
import { InventoryEntityType } from "../schemas/inventory-movement.schema";
import { BranchStatus, type BranchDocument } from "../schemas/branch.schema";
import { AdjustStockDto, TransferStockDto } from "../dto/inventory.dto";
import { ensureString } from "../../common/utils/sanitize-query.util";

interface AuthenticatedGestionUser {
  userId: string;
  email?: string;
  name?: string | null;
  role?: string;
  subrol?: string | null;
  adminPermissions?: string[];
  assignedBranchId?: string | null;
}

interface AuthenticatedGestionRequest extends Request {
  user: AuthenticatedGestionUser;
}

const STORE_SUBROLES = new Set<string>([
  UserSubrole.LIDER_TIENDA,
  UserSubrole.GESTOR_TIENDA,
]);

function isUnrestrictedCaller(user: AuthenticatedGestionUser): boolean {
  if (user.role === (UserRole.SUPERADMIN as string)) return true;
  if (
    user.role === (UserRole.ADMIN as string) &&
    Array.isArray(user.adminPermissions) &&
    user.adminPermissions.includes("*")
  ) {
    return true;
  }
  return false;
}

function canGestionAccessEntity(
  user: AuthenticatedGestionUser,
  entityType: InventoryEntityType,
): boolean {
  if (isUnrestrictedCaller(user)) return true;
  if (user.role === (UserRole.ADMIN as string)) {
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
  const subrol = (user.subrol ?? "").trim();
  if (entityType === InventoryEntityType.PRODUCT) {
    return (
      STORE_SUBROLES.has(subrol) ||
      subrol === (UserSubrole.GESTOR_OFICINA as string)
    );
  }
  if (entityType === InventoryEntityType.EVENT) {
    return subrol === (UserSubrole.LIDER_EVENTOS as string);
  }
  return (
    subrol === (UserSubrole.LIDER_CURSOS as string) ||
    subrol === (UserSubrole.GESTOR_OFICINA as string)
  );
}

function canGestionSyncEntity(
  user: AuthenticatedGestionUser,
  entityType: InventoryEntityType,
): boolean {
  if (isUnrestrictedCaller(user)) return true;
  if (user.role === (UserRole.ADMIN as string)) {
    return canGestionAccessEntity(user, entityType);
  }
  const subrol = (user.subrol ?? "").trim();
  if (entityType === InventoryEntityType.PRODUCT) {
    return STORE_SUBROLES.has(subrol);
  }
  if (entityType === InventoryEntityType.EVENT) {
    return subrol === (UserSubrole.LIDER_EVENTOS as string);
  }
  return subrol === (UserSubrole.LIDER_CURSOS as string);
}

function resolveGestionBranchScope(
  user: AuthenticatedGestionUser,
  requestedBranchId?: unknown,
): string | undefined {
  const cleanRequested = ensureString(requestedBranchId)?.trim();
  if (isUnrestrictedCaller(user)) return cleanRequested;
  const assigned = user.assignedBranchId?.trim();
  if (!assigned) return cleanRequested;
  if (cleanRequested && cleanRequested !== assigned) {
    throw new ForbiddenException(
      "Tu cuenta solo está autorizada para operar sobre tu sucursal asignada.",
    );
  }
  return assigned;
}

function resolveAllowedGestionEntityTypes(
  user: AuthenticatedGestionUser,
): InventoryEntityType[] {
  return [
    InventoryEntityType.PRODUCT,
    InventoryEntityType.EVENT,
    InventoryEntityType.COURSE,
  ].filter((et) => canGestionAccessEntity(user, et));
}

function resolveSafeGestionActorLabel(user: AuthenticatedGestionUser): string {
  const name = user.name?.trim();
  if (name) return name.slice(0, 120);
  return `staff:${user.userId.slice(-6)}`;
}

function sanitizeGestionBranch(branch: BranchDocument) {
  return {
    _id: branch._id,
    code: branch.code,
    slug: branch.slug,
    name: branch.name,
    type: branch.type,
    status: branch.status,
    isDefault: Boolean(branch.isDefault),
    isOnlineFulfillmentEnabled: Boolean(branch.isOnlineFulfillmentEnabled),
    allowsPickup: Boolean(branch.allowsPickup),
    allowsPosSales: Boolean(branch.allowsPosSales),
    address: branch.address ?? null,
    city: branch.city ?? null,
    department: branch.department ?? null,
    phone: branch.phone ?? null,
    schedule: branch.schedule ?? null,
    alegraWarehouseId: branch.alegraWarehouseId ?? null,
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
  async listBranches(@Req() req: AuthenticatedGestionRequest) {
    const branches = await this.branchesService.listBranches(false);
    const assigned = isUnrestrictedCaller(req.user)
      ? null
      : (req.user.assignedBranchId?.trim() ?? null);
    const visible = assigned
      ? branches.filter((b) => String(b._id) === assigned)
      : branches;
    return { branches: visible.map((b) => sanitizeGestionBranch(b)) };
  }

  @Get("overview")
  async getOverview(
    @Req() req: AuthenticatedGestionRequest,
    @Query("branchId") branchId?: string,
  ) {
    const scopedBranchId = resolveGestionBranchScope(req.user, branchId);
    const overview = await this.operationsService.getOverview(scopedBranchId);
    const canProducts = canGestionAccessEntity(
      req.user,
      InventoryEntityType.PRODUCT,
    );
    const canEvents = canGestionAccessEntity(
      req.user,
      InventoryEntityType.EVENT,
    );
    const canCourses = canGestionAccessEntity(
      req.user,
      InventoryEntityType.COURSE,
    );

    const activeBranches = overview.branches
      .filter((b) => b.status === BranchStatus.ACTIVE)
      .filter((b) => !scopedBranchId || String(b._id) === scopedBranchId)
      .map((b) => sanitizeGestionBranch(b));

    const products = canProducts
      ? overview.products.map(
          ({ unitCost: _u, alegraLastSyncError: _e, ...rest }) => rest,
        )
      : [];
    const events = canEvents
      ? overview.events.map(({ alegraLastSyncError: _e, ...rest }) => rest)
      : [];
    const courses = canCourses
      ? overview.courses.map(({ alegraLastSyncError: _e, ...rest }) => rest)
      : [];

    return {
      summary: {
        ...overview.summary,
        branchesCount: activeBranches.length,
        activeBranchesCount: activeBranches.length,
        productsCount: products.length,
        eventsCount: events.length,
        coursesCount: courses.length,
      },
      branches: activeBranches,
      products,
      events,
      courses,
    };
  }

  @Get("barcode/:code")
  async lookupBarcode(
    @Req() req: AuthenticatedGestionRequest,
    @Param("code") code: string,
  ) {
    if (!canGestionAccessEntity(req.user, InventoryEntityType.PRODUCT)) {
      throw new ForbiddenException(
        "No tienes permisos para consultar inventario de tienda.",
      );
    }
    const product = (await this.operationsService.findByBarcodeOrSku(
      code,
    )) as unknown as Record<string, unknown>;
    const {
      unitCost: _unitCost,
      alegraLastSyncError: _alegraLastSyncError,
      ...safeProduct
    } = product;
    return safeProduct;
  }

  @Get("movements")
  async listMovements(
    @Req() req: AuthenticatedGestionRequest,
    @Query("branchId") branchId?: unknown,
    @Query("entityType") entityType?: unknown,
    @Query("limit") limit?: unknown,
  ) {
    const scopedBranchId = resolveGestionBranchScope(req.user, branchId);
    const allowedEntityTypes = resolveAllowedGestionEntityTypes(req.user);
    const requestedType = ensureString(entityType)?.toUpperCase();
    if (
      requestedType &&
      !allowedEntityTypes.includes(requestedType as InventoryEntityType)
    ) {
      throw new ForbiddenException(
        "No tienes permisos para consultar movimientos de esta entidad.",
      );
    }
    const safeLimit = ensureString(limit);
    const result = await this.operationsService.listMovements({
      branchId: scopedBranchId,
      entityType: requestedType,
      allowedEntityTypes,
      limit: safeLimit ? Number.parseInt(safeLimit, 10) : 40,
      page: 1,
    });
    return {
      ...result,
      items: result.items.map((item) => ({
        ...item,
        actorName: item.actorName?.includes("@")
          ? `staff:${(item.actorId ?? "").slice(-6) || "system"}`
          : item.actorName,
      })),
    };
  }

  @Post("adjustments")
  @RequireSubroles(UserSubrole.LIDER_TIENDA, UserSubrole.GESTOR_TIENDA)
  @HttpCode(HttpStatus.OK)
  async adjustStock(
    @Req() req: AuthenticatedGestionRequest,
    @Body() dto: AdjustStockDto,
  ) {
    if (dto.entityType !== InventoryEntityType.PRODUCT) {
      throw new ForbiddenException(
        "El módulo de gestión de tienda solo permite ajustar stock de productos.",
      );
    }
    const scopedBranchId = resolveGestionBranchScope(req.user, dto.branchId);
    return this.operationsService.adjustStock(
      scopedBranchId ? { ...dto, branchId: scopedBranchId } : dto,
      req.user.userId,
      resolveSafeGestionActorLabel(req.user),
    );
  }

  @Post("transfers")
  @RequireSubroles(UserSubrole.LIDER_TIENDA, UserSubrole.GESTOR_TIENDA)
  @HttpCode(HttpStatus.OK)
  async transferStock(
    @Req() req: AuthenticatedGestionRequest,
    @Body() dto: TransferStockDto,
  ) {
    resolveGestionBranchScope(req.user, dto.originBranchId);
    return this.operationsService.transferStock(
      dto,
      req.user.userId,
      resolveSafeGestionActorLabel(req.user),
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
    @Req() req: AuthenticatedGestionRequest,
    @Param("entityType") entityType: string,
    @Param("slug") slug: string,
  ) {
    const type = entityType.trim().toLowerCase();
    if (type === "product" || type === "producto") {
      if (!canGestionSyncEntity(req.user, InventoryEntityType.PRODUCT)) {
        throw new ForbiddenException(
          "No tienes permisos para sincronizar productos con Alegra.",
        );
      }
      return this.syncService.syncProductToAlegra(slug);
    }
    if (type === "event" || type === "evento") {
      if (!canGestionSyncEntity(req.user, InventoryEntityType.EVENT)) {
        throw new ForbiddenException(
          "No tienes permisos para sincronizar eventos con Alegra.",
        );
      }
      return this.syncService.syncEventToAlegra(slug);
    }
    if (type === "course" || type === "curso") {
      if (!canGestionSyncEntity(req.user, InventoryEntityType.COURSE)) {
        throw new ForbiddenException(
          "No tienes permisos para sincronizar cursos con Alegra.",
        );
      }
      return this.syncService.syncCourseToAlegra(slug);
    }
    throw new BadRequestException(
      "Tipo de entidad inválido (usa product, event o course)",
    );
  }

  @Post("sync/full")
  @RequireSubroles(UserSubrole.LIDER_TIENDA, UserSubrole.GESTOR_TIENDA)
  @Throttle({
    default: { ttl: 60000, limit: 2 },
    short: { ttl: 1000, limit: 1 },
    medium: { ttl: 10000, limit: 1 },
    long: { ttl: 60000, limit: 2 },
  })
  @HttpCode(HttpStatus.OK)
  async triggerSync(@Req() req: AuthenticatedGestionRequest) {
    return this.syncService.reconcileAllFromAlegra(
      `gestion:${req.user.userId.slice(-6)}`,
      req.user.userId,
    );
  }
}
