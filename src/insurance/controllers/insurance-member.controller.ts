import {
  Body,
  Controller,
  Get,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import { IdentityVerifiedGuard } from "../../common/guards/identity-verified.guard";
import { searchDaneCities } from "../sura-dane-catalog";
import { SuraConfigService } from "../sura-config.service";
import { SuraQuoteService } from "../sura-quote.service";
import { SuraIssuanceService } from "../sura-issuance.service";
import { CreateSuraQuoteDto } from "../dto/create-sura-quote.dto";
import { CreateSuraIssuanceDto } from "../dto/create-sura-issuance.dto";
import {
  type AuthenticatedInsuranceRequest,
  extractSuraAuditContext,
} from "../sura-request.helper";

@Controller("insurance/sura")
export class InsuranceMemberController {
  constructor(
    private readonly configService: SuraConfigService,
    private readonly quoteService: SuraQuoteService,
    private readonly issuanceService: SuraIssuanceService,
  ) {}

  @Get("status")
  getStatus() {
    return this.configService.getPublicStatus();
  }

  @Get("catalog/cities")
  searchCities(@Query("q") q?: string, @Query("limit") limit?: string) {
    const parsedLimit = limit ? Number.parseInt(limit, 10) : 50;
    return {
      cities: searchDaneCities(
        q,
        Number.isFinite(parsedLimit) ? parsedLimit : 50,
      ),
    };
  }

  @Get("prefill")
  @UseGuards(IdentityVerifiedGuard)
  getPrefill(@Req() req: AuthenticatedInsuranceRequest) {
    return this.quoteService.getMemberPrefill(req.user.userId);
  }

  @Post("quotes")
  @UseGuards(IdentityVerifiedGuard)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  createQuote(
    @Req() req: AuthenticatedInsuranceRequest,
    @Body() dto: CreateSuraQuoteDto,
  ) {
    return this.quoteService.createQuote(
      req.user.userId,
      dto,
      extractSuraAuditContext(req),
    );
  }

  @Get("quotes")
  @UseGuards(IdentityVerifiedGuard)
  listQuotes(
    @Req() req: AuthenticatedInsuranceRequest,
    @Query("limit") limit?: string,
  ) {
    const parsed = limit ? Number.parseInt(limit, 10) : 20;
    return this.quoteService.listMemberQuotes(
      req.user.userId,
      Number.isFinite(parsed) ? parsed : 20,
    );
  }

  @Get("quotes/:id")
  @UseGuards(IdentityVerifiedGuard)
  getQuote(@Req() req: AuthenticatedInsuranceRequest, @Param("id") id: string) {
    return this.quoteService.getMemberQuoteById(req.user.userId, id);
  }

  @Post("issuances")
  @UseGuards(IdentityVerifiedGuard)
  @Throttle({ default: { limit: 3, ttl: 60_000 } })
  createIssuance(
    @Req() req: AuthenticatedInsuranceRequest,
    @Body() dto: CreateSuraIssuanceDto,
  ) {
    return this.issuanceService.createIssuance(
      req.user.userId,
      dto,
      extractSuraAuditContext(req),
    );
  }

  @Get("issuances")
  @UseGuards(IdentityVerifiedGuard)
  listIssuances(
    @Req() req: AuthenticatedInsuranceRequest,
    @Query("limit") limit?: string,
  ) {
    const parsed = limit ? Number.parseInt(limit, 10) : 20;
    return this.issuanceService.listMemberIssuances(
      req.user.userId,
      Number.isFinite(parsed) ? parsed : 20,
    );
  }

  @Get("issuances/:id")
  @UseGuards(IdentityVerifiedGuard)
  getIssuance(
    @Req() req: AuthenticatedInsuranceRequest,
    @Param("id") id: string,
  ) {
    return this.issuanceService.getMemberIssuanceById(req.user.userId, id);
  }

  @Post("issuances/:id/refresh")
  @UseGuards(IdentityVerifiedGuard)
  @Throttle({ default: { limit: 6, ttl: 60_000 } })
  refreshIssuance(
    @Req() req: AuthenticatedInsuranceRequest,
    @Param("id") id: string,
  ) {
    return this.issuanceService.refreshForMember(req.user.userId, id);
  }
}
