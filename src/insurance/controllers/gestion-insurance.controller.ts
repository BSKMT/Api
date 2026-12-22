import {
  Body,
  Controller,
  Get,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import { GestionGuard } from "../../common/guards/gestion.guard";
import { RequireSubroles } from "../../common/decorators/subroles.decorator";
import { UserSubrole } from "../../users/schemas/user.schema";
import { SuraIssuanceService } from "../sura-issuance.service";
import {
  AddSuraInternalNoteDto,
  AssignSuraIssuanceDto,
} from "../dto/sura-ops.dto";
import type { AuthenticatedInsuranceRequest } from "../sura-request.helper";

@Controller("gestion/insurance")
@UseGuards(GestionGuard)
@RequireSubroles(
  UserSubrole.LIDER_SEGUROS,
  UserSubrole.GESTOR_SEGUROS,
  UserSubrole.LIDER_ATENCION_MIEMBRO,
  UserSubrole.LIDER_MEMBRESIAS,
)
export class GestionInsuranceController {
  constructor(private readonly issuanceService: SuraIssuanceService) {}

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
      req.user.name || req.user.email || "Gestor BSKMT",
      dto.note,
    );
  }

  @Patch("issuances/:id/assign")
  assignGestor(
    @Req() req: AuthenticatedInsuranceRequest,
    @Param("id") id: string,
    @Body() dto: AssignSuraIssuanceDto,
  ) {
    return this.issuanceService.assignGestor(
      id,
      dto.gestorUserId === undefined ? req.user.userId : dto.gestorUserId,
    );
  }
}
