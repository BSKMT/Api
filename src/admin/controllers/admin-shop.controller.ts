import {
  Controller,
  Get,
  Post,
  Put,
  Patch,
  Delete,
  Body,
  Param,
  Query,
  Req,
  UseGuards,
  HttpCode,
  HttpStatus,
} from "@nestjs/common";
import type { Request } from "express";
import { SessionGuard } from "../../auth/session.guard";
import { RolesGuard } from "../../common/guards/roles.guard";
import { Roles, Role } from "../../common/decorators";
import { AdminShopService } from "../services/admin-shop.service";
import { CreateProductDto } from "../dto/create-product.dto";
import { UpdateProductDto } from "../dto/update-product.dto";
import { UpdateOrderStatusDto } from "../dto/update-order-status.dto";
import { ProductStatus } from "../../shop/schemas/product.schema";

interface AuthenticatedRequest extends Request {
  user: { userId: string; email?: string; role?: string };
}

@Controller("admin/shop")
@UseGuards(SessionGuard, RolesGuard)
@Roles(Role.ADMIN, Role.EVENT_MANAGER)
export class AdminShopController {
  constructor(private readonly adminShopService: AdminShopService) {}

  @Get("products")
  async listProducts(
    @Query("status") status?: string,
    @Query("collection") collection?: string,
    @Query("collectionName") collectionName?: string,
    @Query("limit") limit?: string,
    @Query("page") page?: string,
  ) {
    return this.adminShopService.listProducts({
      status,
      collection: collectionName ?? collection,
      limit: limit ? Number.parseInt(limit, 10) : 50,
      page: page ? Number.parseInt(page, 10) : 1,
    });
  }

  @Get("products/:slug")
  async getProduct(@Param("slug") slug: string) {
    return this.adminShopService.getProduct(slug);
  }

  @Post("products")
  @HttpCode(HttpStatus.CREATED)
  async createProduct(
    @Req() req: AuthenticatedRequest,
    @Body() dto: CreateProductDto,
  ) {
    return this.adminShopService.createProduct(dto, req.user.userId);
  }

  @Put("products/:slug")
  @Patch("products/:slug")
  async updateProduct(
    @Req() req: AuthenticatedRequest,
    @Param("slug") slug: string,
    @Body() dto: UpdateProductDto,
  ) {
    return this.adminShopService.updateProduct(slug, dto, req.user.userId);
  }

  @Delete("products/:slug")
  async removeProduct(
    @Req() req: AuthenticatedRequest,
    @Param("slug") slug: string,
  ) {
    return this.adminShopService.deleteProduct(slug, req.user.userId);
  }

  @Post("products/:slug/publish")
  @HttpCode(HttpStatus.OK)
  async publish(@Req() req: AuthenticatedRequest, @Param("slug") slug: string) {
    return this.adminShopService.setProductStatus(
      slug,
      ProductStatus.PUBLISHED,
      req.user.userId,
    );
  }

  @Post("products/:slug/discontinue")
  @HttpCode(HttpStatus.OK)
  async discontinue(
    @Req() req: AuthenticatedRequest,
    @Param("slug") slug: string,
  ) {
    return this.adminShopService.setProductStatus(
      slug,
      ProductStatus.DISCONTINUED,
      req.user.userId,
    );
  }

  @Get("orders")
  async listOrders(
    @Query("status") status?: string,
    @Query("limit") limit?: string,
    @Query("page") page?: string,
  ) {
    return this.adminShopService.listOrders({
      status,
      limit: limit ? Number.parseInt(limit, 10) : 50,
      page: page ? Number.parseInt(page, 10) : 1,
    });
  }

  @Get("orders/:orderNumber")
  async getOrder(@Param("orderNumber") orderNumber: string) {
    return this.adminShopService.getOrder(orderNumber);
  }

  @Post("orders/:orderNumber/status")
  @Put("orders/:orderNumber/status")
  @Patch("orders/:orderNumber/status")
  @HttpCode(HttpStatus.OK)
  async updateOrderStatus(
    @Req() req: AuthenticatedRequest,
    @Param("orderNumber") orderNumber: string,
    @Body() dto: UpdateOrderStatusDto,
  ) {
    return this.adminShopService.updateOrderStatus(
      orderNumber,
      dto,
      req.user.userId,
      // M-7: Provide the actor's role so the service can forbid
      // EVENT_MANAGER from marking an order as PAID without payment
      // evidence. Only ADMIN may clear a PENDING-to-PAID transition
      // (e.g., to record an outside-collected payment).
      req.user.role ?? "",
    );
  }
}
