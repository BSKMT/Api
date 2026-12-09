import {
  All,
  Controller,
  Get,
  Post,
  Delete,
  Body,
  Param,
  Query,
  Req,
  UseGuards,
  HttpCode,
  HttpStatus,
  MethodNotAllowedException,
  NotFoundException,
  Headers,
  UnauthorizedException,
  Logger,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Throttle } from "@nestjs/throttler";
import { createHash, timingSafeEqual } from "node:crypto";
import type { Request } from "express";
import { Public } from "../common/decorators";
import { SessionGuard } from "../auth/session.guard";
import { IdentityVerifiedGuard } from "../common/guards";
import { UsersService } from "../users/users.service";
import { ShopService } from "./shop.service";
import { CreateOrderDto } from "./dto/create-order.dto";
import { AddWishlistDto } from "./dto/add-wishlist.dto";
import { ensureString } from "../common/utils/sanitize-query.util";
import { parsePositiveInt } from "../common/utils/pagination.util";
import { isActiveMember } from "../common/utils/membership-access.util";
import type { EnvironmentConfig } from "../config/config.interface";

interface AuthenticatedRequest extends Request {
  user: { userId: string; email?: string };
}

@Controller("shop")
export class ShopController {
  private readonly logger = new Logger(ShopController.name);

  constructor(
    private readonly shopService: ShopService,
    private readonly usersService: UsersService,
    private readonly configService: ConfigService<EnvironmentConfig>,
  ) {}

  @Public()
  @Throttle({
    default: { ttl: 60000, limit: 120 },
    short: { ttl: 1000, limit: 20 },
    medium: { ttl: 10000, limit: 60 },
    long: { ttl: 60000, limit: 120 },
  })
  @Get("products")
  async getProducts(
    @Query("limit") limit?: string,
    @Query("featured") featured?: string,
    @Query("collection") collection?: unknown,
    @Query("collectionName") collectionName?: unknown,
  ) {
    // M2: Sanitize collection param — public endpoint, prevent NoSQL injection
    const safeCollection = ensureString(collectionName ?? collection);
    return this.shopService.getProducts(
      parsePositiveInt(limit, 20, 100),
      featured === "true",
      safeCollection,
    );
  }

  @Public()
  @Throttle({
    default: { ttl: 60000, limit: 120 },
    short: { ttl: 1000, limit: 20 },
    medium: { ttl: 10000, limit: 60 },
    long: { ttl: 60000, limit: 120 },
  })
  @Get("upcoming")
  async getUpcomingReleases(@Query("limit") limit?: string) {
    return this.shopService.getUpcomingReleases(
      parsePositiveInt(limit, 10, 100),
    );
  }

  @Public()
  @Throttle({
    default: { ttl: 60000, limit: 120 },
    short: { ttl: 1000, limit: 20 },
    medium: { ttl: 10000, limit: 60 },
    long: { ttl: 60000, limit: 120 },
  })
  @Get("product/:slug")
  async getProductBySlug(@Param("slug") slug: string) {
    const product = await this.shopService.getProductBySlug(slug);
    if (!product) {
      throw new NotFoundException("Producto no encontrado");
    }
    return product;
  }

  /**
   * A-KYC: shop orders require a verified identity
   * (OWASP A01 — server-side enforcement).
   */
  @UseGuards(SessionGuard, IdentityVerifiedGuard)
  @Throttle({ default: { ttl: 60000, limit: 5 } })
  @Post(["order", "orders"])
  @HttpCode(HttpStatus.CREATED)
  async createOrder(
    @Req() req: AuthenticatedRequest,
    @Body() dto: CreateOrderDto,
  ) {
    const { userId } = req.user;
    const fullUser = await this.usersService.findById(userId);
    const membershipLevel = isActiveMember(fullUser)
      ? (fullUser?.membershipLevel ?? null)
      : null;
    return this.shopService.createOrder(userId, dto, membershipLevel);
  }

  @UseGuards(SessionGuard)
  @Post("order/cancel/:orderNumber")
  @HttpCode(HttpStatus.OK)
  async cancelOrder(
    @Req() req: AuthenticatedRequest,
    @Param("orderNumber") orderNumber: string,
  ) {
    const { userId } = req.user;
    return this.shopService.cancelOrder(userId, orderNumber);
  }

  @UseGuards(SessionGuard)
  @Get("my-orders")
  async getMyOrders(@Req() req: AuthenticatedRequest) {
    const { userId } = req.user;
    return this.shopService.getMyOrders(userId);
  }

  @UseGuards(SessionGuard)
  @Get("wishlist")
  async getWishlist(@Req() req: AuthenticatedRequest) {
    const { userId } = req.user;
    return this.shopService.getWishlist(userId);
  }

  @UseGuards(SessionGuard)
  @Post("wishlist/add")
  @HttpCode(HttpStatus.CREATED)
  async addToWishlist(
    @Req() req: AuthenticatedRequest,
    @Body() dto: AddWishlistDto,
  ) {
    const { userId } = req.user;
    return this.shopService.addToWishlist(userId, dto.productSlug);
  }

  @UseGuards(SessionGuard)
  @Post("wishlist/remove")
  @HttpCode(HttpStatus.OK)
  async removeFromWishlist(
    @Req() req: AuthenticatedRequest,
    @Body() dto: AddWishlistDto,
  ) {
    // M2: Use proper DTO instead of raw @Body("productSlug") — prevents
    // NoSQL injection via {"productSlug":{"$ne":null}} deleting all wishlist items
    const { userId } = req.user;
    return this.shopService.removeFromWishlist(userId, dto.productSlug);
  }

  @UseGuards(SessionGuard)
  @Delete("wishlist")
  @HttpCode(HttpStatus.OK)
  async deleteFromWishlist(
    @Req() req: AuthenticatedRequest,
    @Body() dto: AddWishlistDto,
  ) {
    const { userId } = req.user;
    return this.shopService.removeFromWishlist(userId, dto.productSlug);
  }

  @Public()
  @Throttle({
    default: { ttl: 60000, limit: 10 },
    short: { ttl: 1000, limit: 2 },
    medium: { ttl: 10000, limit: 4 },
    long: { ttl: 60000, limit: 10 },
  })
  @All("internal/cron/expire-pending")
  @HttpCode(HttpStatus.OK)
  async expireStalePendingOrders(
    @Req() req: Request,
    @Headers("x-cron-secret") headerSecret: string | undefined,
    @Headers("x-edge-secret") edgeSecret: string | undefined,
    @Headers("authorization") authorization: string | undefined,
  ) {
    if (req.method !== "GET" && req.method !== "POST") {
      throw new MethodNotAllowedException("Only GET and POST are supported");
    }
    this.assertCronSecret(headerSecret, authorization, edgeSecret);
    const startedAt = Date.now();
    const expiredCount = await this.shopService.expireStalePendingOrders();
    const elapsed = Date.now() - startedAt;
    this.logger.log(
      `shop expire-pending cron completed in ${elapsed}ms — ${expiredCount} expired`,
    );
    return { ok: true, expired: expiredCount, elapsedMs: elapsed };
  }

  private assertCronSecret(
    headerSecret: string | undefined,
    authorization: string | undefined,
    edgeSecret?: string,
  ): void {
    const expected =
      this.configService.get<string>("CRON_SECRET", { infer: true })?.trim() ??
      "";
    const expectedEdge =
      this.configService
        .get<string>("INTERNAL_EDGE_SECRET", { infer: true })
        ?.trim() ?? "";
    const provided = (
      headerSecret ??
      (authorization?.startsWith("Bearer ")
        ? authorization.slice("Bearer ".length)
        : undefined) ??
      ""
    ).trim();

    const matchesSecret = (candidate: string, target: string): boolean => {
      if (!candidate || !target) return false;
      const a = createHash("sha256").update(candidate).digest();
      const b = createHash("sha256").update(target).digest();
      return timingSafeEqual(a, b);
    };

    const cronOk = matchesSecret(provided, expected);
    const edgeOk = matchesSecret(edgeSecret?.trim() ?? "", expectedEdge);

    if (!cronOk && !edgeOk) {
      this.logger.warn(
        "Unauthorized cron invocation — secret mismatch (or missing).",
      );
      throw new UnauthorizedException("Invalid or missing cron secret");
    }
  }
}
