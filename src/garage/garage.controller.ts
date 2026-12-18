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
import { Throttle } from "@nestjs/throttler";
import type { Request } from "express";
import { SessionGuard } from "../auth/session.guard";
import { IdentityVerifiedGuard } from "../common/guards/identity-verified.guard";
import {
  AlliedWorkshopGuard,
  type AlliedWorkshopRequest,
} from "./guards/allied-workshop.guard";
import { Public } from "../common/decorators";
import { GarageService } from "./garage.service";
import { CreateMotorcycleDto } from "./dto/create-motorcycle.dto";
import { UpdateMotorcycleDto } from "./dto/update-motorcycle.dto";
import { UpdateOdometerDto } from "./dto/update-odometer.dto";
import { CreateMaintenanceDto } from "./dto/create-maintenance.dto";
import { AlliedServiceOrderDto } from "./dto/allied-service-order.dto";
import { VerifyRuntDto } from "./dto/verify-runt.dto";
import { LookupPlateDto } from "./dto/lookup-plate.dto";
import { CreateFuelLogDto, TripCheckDto } from "./dto/fuel-log.dto";
import { ensureString } from "../common/utils/sanitize-query.util";
import { ParseObjectIdPipe } from "../common/pipes/parse-object-id.pipe";

interface AuthenticatedRequest extends Request {
  user: { userId: string; email?: string };
}

@Controller("garage")
@UseGuards(SessionGuard)
export class GarageController {
  constructor(private readonly garageService: GarageService) {}

  @Get()
  async getDashboard(
    @Req() req: AuthenticatedRequest,
    @Query("motorcycleId") motorcycleId?: unknown,
  ) {
    const motoId = motorcycleId ? ensureString(motorcycleId) : undefined;
    return this.garageService.getDashboard(req.user.userId, motoId);
  }

  @Post("motorcycles")
  @HttpCode(HttpStatus.CREATED)
  async createMotorcycle(
    @Req() req: AuthenticatedRequest,
    @Body() dto: CreateMotorcycleDto,
  ) {
    return this.garageService.createMotorcycle(req.user.userId, dto);
  }

  @Put("motorcycles/:id")
  async updateMotorcycle(
    @Req() req: AuthenticatedRequest,
    @Param("id", ParseObjectIdPipe) id: string,
    @Body() dto: UpdateMotorcycleDto,
  ) {
    return this.garageService.updateMotorcycle(req.user.userId, id, dto);
  }

  @Patch("motorcycles/:id")
  async patchMotorcycle(
    @Req() req: AuthenticatedRequest,
    @Param("id", ParseObjectIdPipe) id: string,
    @Body() dto: UpdateMotorcycleDto,
  ) {
    return this.garageService.updateMotorcycle(req.user.userId, id, dto);
  }

  @Delete("motorcycles/:id")
  async deleteMotorcycle(
    @Req() req: AuthenticatedRequest,
    @Param("id", ParseObjectIdPipe) id: string,
  ) {
    return this.garageService.deleteMotorcycle(req.user.userId, id);
  }

  @Post("motorcycles/:id/odometer")
  @HttpCode(HttpStatus.OK)
  async updateOdometer(
    @Req() req: AuthenticatedRequest,
    @Param("id", ParseObjectIdPipe) id: string,
    @Body() dto: UpdateOdometerDto,
  ) {
    return this.garageService.updateOdometer(req.user.userId, id, dto);
  }

  @Post("motorcycles/:id/maintenance")
  @HttpCode(HttpStatus.CREATED)
  async createMaintenance(
    @Req() req: AuthenticatedRequest,
    @Param("id", ParseObjectIdPipe) id: string,
    @Body() dto: CreateMaintenanceDto,
  ) {
    return this.garageService.createMaintenance(req.user.userId, id, dto);
  }

  @Post("motorcycles/:id/verify-runt")
  @UseGuards(IdentityVerifiedGuard)
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { ttl: 60000, limit: 3 } })
  async verifyRunt(
    @Req() req: AuthenticatedRequest,
    @Param("id", ParseObjectIdPipe) id: string,
    @Body() dto?: VerifyRuntDto,
  ) {
    return this.garageService.verifyMotorcycleWithRunt(
      req.user.userId,
      id,
      dto,
    );
  }

  @Post("lookup-plate")
  @UseGuards(IdentityVerifiedGuard)
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { ttl: 60000, limit: 3 } })
  async lookupPlatePost(
    @Req() req: AuthenticatedRequest,
    @Body() dto: LookupPlateDto,
  ) {
    return await this.garageService.lookupVehicleByPlate(
      req.user.userId,
      dto.plate,
      {
        documentType: dto.documentType,
        documentNumber: dto.documentNumber,
      },
    );
  }

  @Get(["motorcycles/:id/diagnostic", "motorcycles/:id/verifik-diagnostic"])
  @UseGuards(IdentityVerifiedGuard)
  @Throttle({ default: { ttl: 60000, limit: 3 } })
  async getMotorcycleDiagnostic(
    @Req() req: AuthenticatedRequest,
    @Param("id", ParseObjectIdPipe) id: string,
  ) {
    return await this.garageService.getMotorcycleDiagnostic(
      req.user.userId,
      id,
    );
  }

  @Post(["motorcycles/:id/sync", "motorcycles/:id/verifik-sync"])
  @UseGuards(IdentityVerifiedGuard)
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { ttl: 60000, limit: 5 } })
  async syncMotorcycleWithVerifik(
    @Req() req: AuthenticatedRequest,
    @Param("id", ParseObjectIdPipe) id: string,
    @Body() dto?: VerifyRuntDto,
  ) {
    return await this.garageService.syncMotorcycleWithVerifik(
      req.user.userId,
      id,
      dto,
    );
  }

  @Post("motorcycles/:id/simit-check")
  @UseGuards(IdentityVerifiedGuard)
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { ttl: 60000, limit: 3 } })
  async checkMotorcycleSimit(
    @Req() req: AuthenticatedRequest,
    @Param("id", ParseObjectIdPipe) id: string,
  ) {
    return await this.garageService.checkMotorcycleSimit(req.user.userId, id);
  }

  @Get("motorcycles/:id/fuel")
  async listFuelLogs(
    @Req() req: AuthenticatedRequest,
    @Param("id", ParseObjectIdPipe) id: string,
  ) {
    return await this.garageService.listFuelLogs(req.user.userId, id);
  }

  @Post("motorcycles/:id/fuel")
  @HttpCode(HttpStatus.CREATED)
  @Throttle({ default: { ttl: 60000, limit: 20 } })
  async createFuelLog(
    @Req() req: AuthenticatedRequest,
    @Param("id", ParseObjectIdPipe) id: string,
    @Body() dto: CreateFuelLogDto,
  ) {
    return await this.garageService.createFuelLog(req.user.userId, id, dto);
  }

  @Delete("motorcycles/:id/fuel/:fuelId")
  async deleteFuelLog(
    @Req() req: AuthenticatedRequest,
    @Param("id", ParseObjectIdPipe) id: string,
    @Param("fuelId", ParseObjectIdPipe) fuelId: string,
  ) {
    return await this.garageService.deleteFuelLog(req.user.userId, id, fuelId);
  }

  @Post("motorcycles/:id/trip-check")
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { ttl: 60000, limit: 20 } })
  async runTripCheck(
    @Req() req: AuthenticatedRequest,
    @Param("id", ParseObjectIdPipe) id: string,
    @Body() dto: TripCheckDto,
  ) {
    return await this.garageService.runTripCheck(req.user.userId, id, dto);
  }

  @Get("pico-y-placa")
  @Throttle({ default: { ttl: 60000, limit: 60 } })
  async evaluatePicoYPlaca(
    @Req() req: AuthenticatedRequest,
    @Query("motorcycleId") motorcycleId?: unknown,
    @Query("plate") plate?: unknown,
    @Query("municipality") municipality?: unknown,
    @Query("department") department?: unknown,
  ) {
    return await this.garageService.evaluatePicoYPlacaForUser(req.user.userId, {
      motorcycleId: ensureString(motorcycleId),
      plate: ensureString(plate),
      municipality: ensureString(municipality),
      department: ensureString(department),
    });
  }

  @Public()
  @Get("pico-y-placa/catalog")
  @Throttle({ default: { ttl: 60000, limit: 30 } })
  getPicoYPlacaCatalog() {
    return this.garageService.getPicoYPlacaCatalog();
  }

  @Post("sync-from-profile")
  @HttpCode(HttpStatus.OK)
  async syncFromProfile(@Req() req: AuthenticatedRequest) {
    return await this.garageService.syncMotorcycleFromProfile(req.user.userId);
  }

  @Public()
  @Post("allied/service-order")
  @UseGuards(AlliedWorkshopGuard)
  @HttpCode(HttpStatus.CREATED)
  @Throttle({ default: { ttl: 60000, limit: 10 } })
  async recordAlliedServiceOrder(
    @Req() req: AlliedWorkshopRequest,
    @Body() dto: AlliedServiceOrderDto,
  ) {
    return this.garageService.recordAlliedServiceOrder(
      dto,
      req.alliedWorkshopName,
      {
        requestId: req.headers?.["x-request-id"] as string | undefined,
        clientIp: req.ip,
        method: req.method,
        path: req.originalUrl || req.url,
        userAgent: req.headers?.["user-agent"] ?? null,
      },
    );
  }

  @Public()
  @Get(["allied/workshops", "allied-workshops"])
  async getAlliedWorkshops() {
    return await this.garageService.getAlliedWorkshops();
  }
}
