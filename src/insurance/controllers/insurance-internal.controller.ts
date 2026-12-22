import { Controller, Get, Param, Post, UseGuards } from "@nestjs/common";
import { Public } from "../../common/decorators/public.decorator";
import { InternalEdgeSecretGuard } from "../../common/guards/internal-edge-secret.guard";
import { SuraIssuanceService } from "../sura-issuance.service";

@Controller("internal/insurance/sura")
@Public()
@UseGuards(InternalEdgeSecretGuard)
export class InsuranceInternalController {
  constructor(private readonly issuanceService: SuraIssuanceService) {}

  @Post(":id/poll-status")
  pollStatus(@Param("id") id: string) {
    return this.issuanceService.pollIssuanceStatus(id);
  }

  @Get("cron/sweep-pending")
  sweepPending() {
    return this.issuanceService.sweepPendingIssuances();
  }
}
