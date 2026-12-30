import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Req,
  UseGuards,
} from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import type { Request } from "express";
import { SessionGuard } from "../../auth/session.guard";
import { Public } from "../../common/decorators";
import { LogisticsService } from "../logistics.service";
import { SkydropxConfigService } from "../skydropx-config.service";
import { QuoteShippingDto } from "../dto/logistics.dto";

interface AuthenticatedLogisticsRequest extends Request {
  user: { userId: string; email?: string; role?: string };
}

@Controller("logistics")
export class LogisticsMemberController {
  constructor(
    private readonly logisticsService: LogisticsService,
    private readonly skydropxConfig: SkydropxConfigService,
  ) {}

  @Public()
  @Throttle({ default: { ttl: 60_000, limit: 60 } })
  @Get("status")
  getStatus() {
    return this.skydropxConfig.getPublicStatus();
  }

  @UseGuards(SessionGuard)
  @Throttle({ default: { ttl: 60_000, limit: 30 } })
  @Get("postal-codes/:postalCode")
  lookupPostalCode(@Param("postalCode") postalCode: string) {
    return this.logisticsService.lookupPostalCode(postalCode);
  }

  @UseGuards(SessionGuard)
  @Throttle({ default: { ttl: 60_000, limit: 15 } })
  @Post("quote")
  @HttpCode(HttpStatus.OK)
  quoteShipping(
    @Req() req: AuthenticatedLogisticsRequest,
    @Body() dto: QuoteShippingDto,
  ) {
    return this.logisticsService.quoteShipping(req.user.userId, dto, false);
  }

  @UseGuards(SessionGuard)
  @Get("my-shipments")
  getMyShipments(@Req() req: AuthenticatedLogisticsRequest) {
    return this.logisticsService.getMemberShipments(req.user.userId);
  }

  @UseGuards(SessionGuard)
  @Get("my-shipments/:reference")
  getMyShipmentDetail(
    @Req() req: AuthenticatedLogisticsRequest,
    @Param("reference") reference: string,
  ) {
    return this.logisticsService.getMemberShipmentDetail(
      req.user.userId,
      reference,
    );
  }

  @UseGuards(SessionGuard)
  @Throttle({ default: { ttl: 60_000, limit: 6 } })
  @Post("my-shipments/:reference/refresh")
  @HttpCode(HttpStatus.OK)
  refreshMyShipment(
    @Req() req: AuthenticatedLogisticsRequest,
    @Param("reference") reference: string,
  ) {
    return this.logisticsService.refreshMemberShipment(
      req.user.userId,
      reference,
    );
  }
}
