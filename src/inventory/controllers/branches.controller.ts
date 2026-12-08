import { Controller, Get, Res } from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import type { Response } from "express";
import { Public } from "../../common/decorators";
import { InventoryBranchesService } from "../inventory-branches.service";

/**
 * Controlador público de sucursales físicas activas BSKMT.
 * Consumido por la tienda en línea (New-panel), la app móvil (New-App)
 * y la landing page (New-LandingPage).
 */
@Controller("branches")
export class BranchesController {
  constructor(private readonly branchesService: InventoryBranchesService) {}

  @Public()
  @Get("public")
  @Throttle({
    default: { ttl: 60000, limit: 120 },
    short: { ttl: 1000, limit: 20 },
    medium: { ttl: 10000, limit: 60 },
    long: { ttl: 60000, limit: 120 },
  })
  async listPublicBranches(@Res({ passthrough: true }) res?: Response) {
    if (res) {
      res.setHeader(
        "Cache-Control",
        "public, max-age=30, s-maxage=60, stale-while-revalidate=120",
      );
    }
    const branches = await this.branchesService.getPublicBranches();
    return { branches };
  }
}
