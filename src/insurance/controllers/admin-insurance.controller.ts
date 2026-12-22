import {
  Body,
  Controller,
  Get,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
  UseGuards,
} from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import { RolesGuard } from "../../common/guards/roles.guard";
import { SuperAdminGuard } from "../../common/guards/superadmin.guard";
import { Role, Roles } from "../../common/decorators/roles.decorator";
import { SuraConfigService } from "../sura-config.service";
import { SuraQuoteService } from "../sura-quote.service";
import { SuraIssuanceService } from "../sura-issuance.service";
import { UpdateSuraConfigDto } from "../dto/update-sura-config.dto";
import {
  AddSuraInternalNoteDto,
  AssignSuraIssuanceDto,
  SearchSuraQuotationDto,
} from "../dto/sura-ops.dto";
import {
  type AuthenticatedInsuranceRequest,
  extractSuraAuditContext,
} from "../sura-request.helper";

@Controller("admin/insurance")
@UseGuards(RolesGuard)
@Roles(Role.ADMIN, Role.SUPERADMIN)
export class AdminInsuranceController {
  constructor(
    private readonly configService: SuraConfigService,
    private readonly quoteService: SuraQuoteService,
    private readonly issuanceService: SuraIssuanceService,
  ) {}

  @Get("metrics")
  getMetrics() {
    return this.issuanceService.getAdminMetrics();
  }

  @Get("issuances")
  listIssuances(
    @Query("status") status?: string,
    @Query("modality") modality?: string,
    @Query("limit") limit?: string,
  ) {
    const parsed = limit ? Number.parseInt(limit, 10) : 50;
    return this.issuanceService.listOpsIssuances({
      status,
      modality,
      limit: Number.isFinite(parsed) ? parsed : 50,
    });
  }

  @Post("issuances/:id/refresh")
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  refreshIssuance(@Param("id") id: string) {
    return this.issuanceService.pollIssuanceStatus(id);
  }

  @Post("issuances/:id/notes")
  addInternalNote(
    @Req() req: AuthenticatedInsuranceRequest,
    @Param("id") id: string,
    @Body() dto: AddSuraInternalNoteDto,
  ) {
    return this.issuanceService.addInternalNote(
      id,
      req.user.userId,
      req.user.name || req.user.email || "Admin BSKMT",
      dto.note,
    );
  }

  @Patch("issuances/:id/assign")
  assignGestor(@Param("id") id: string, @Body() dto: AssignSuraIssuanceDto) {
    return this.issuanceService.assignGestor(id, dto.gestorUserId ?? null);
  }

  @Post("quotations/search")
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  searchUpstreamQuotation(
    @Req() req: AuthenticatedInsuranceRequest,
    @Body() dto: SearchSuraQuotationDto,
  ) {
    return this.quoteService.searchUpstreamQuotation(
      dto,
      req.user.userId,
      extractSuraAuditContext(req),
    );
  }

  @Get("config")
  @UseGuards(SuperAdminGuard)
  getSuperadminConfig() {
    return this.configService.getSuperadminConfig();
  }

  @Put("config")
  @UseGuards(SuperAdminGuard)
  updateSuperadminConfig(
    @Req() req: AuthenticatedInsuranceRequest,
    @Body() dto: UpdateSuraConfigDto,
  ) {
    return this.configService.updateSuperadminConfig(
      dto,
      req.user.userId,
      extractSuraAuditContext(req),
    );
  }

  @Get("diagnostics")
  @UseGuards(SuperAdminGuard)
  getDiagnostics() {
    return this.configService.getDiagnostics();
  }
}
