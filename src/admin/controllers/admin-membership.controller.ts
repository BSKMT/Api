import {
  Controller,
  Get,
  Post,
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
import { SessionGuard } from "../../auth/session.guard";
import { RolesGuard } from "../../common/guards/roles.guard";
import { SuperAdminGuard } from "../../common/guards/superadmin.guard";
import { Roles, Role } from "../../common/decorators";
import { AdminMembershipService } from "../services/admin-membership.service";
import { RejectRefundDto } from "../dto/reject-refund.dto";
import { ExtendMembershipDto } from "../dto/extend-membership.dto";
import { ParseObjectIdPipe } from "../../common/pipes/parse-object-id.pipe";
import {
  ReviewSavingsExtensionDto,
  ReviewSavingsRefundConsoleDto,
  ReviewSavingsRefundFinanceDto,
  ReviewSavingsLegalDto,
} from "../../membership/dto/savings-plan.dto";

interface AuthenticatedRequest extends Request {
  user: { userId: string; email?: string; role?: string };
}

@Controller("admin/membership")
@UseGuards(SessionGuard, RolesGuard)
@Roles(Role.ADMIN)
export class AdminMembershipController {
  constructor(
    private readonly adminMembershipService: AdminMembershipService,
  ) {}

  @Get("transactions")
  async listTransactions(
    @Query("status") status?: string,
    @Query("userId") userId?: string,
    @Query("isRenewal") isRenewal?: string,
    @Query("limit") limit?: string,
    @Query("page") page?: string,
  ) {
    return this.adminMembershipService.listTransactions({
      status,
      userId,
      isRenewal: isRenewal === undefined ? undefined : isRenewal === "true",
      limit: limit ? Number.parseInt(limit, 10) : 50,
      page: page ? Number.parseInt(page, 10) : 1,
    });
  }

  @Get("transactions/:reference")
  async getTransaction(@Param("reference") reference: string) {
    return this.adminMembershipService.getTransaction(reference);
  }

  @Get("members")
  async listMembers(
    @Req() req: AuthenticatedRequest,
    @Query("status") status?: "active" | "expired" | "user",
    @Query("limit") limit?: string,
    @Query("page") page?: string,
  ) {
    return this.adminMembershipService.listMembers({
      status,
      limit: limit ? Number.parseInt(limit, 10) : 50,
      page: page ? Number.parseInt(page, 10) : 1,
      callerRole: req.user.role,
    });
  }

  @Get("members/:userId")
  async getMember(
    @Req() req: AuthenticatedRequest,
    @Param("userId", ParseObjectIdPipe) userId: string,
  ) {
    return this.adminMembershipService.getMember(userId, req.user.role);
  }

  @Post("members/:userId/activate")
  @Throttle({ medium: { ttl: 60000, limit: 10 } })
  @HttpCode(HttpStatus.OK)
  async activate(
    @Req() req: AuthenticatedRequest,
    @Param("userId", ParseObjectIdPipe) userId: string,
  ) {
    return this.adminMembershipService.activateMembership(
      userId,
      req.user.userId,
    );
  }

  @Post("members/:userId/extend")
  @Throttle({ medium: { ttl: 60000, limit: 10 } })
  @HttpCode(HttpStatus.OK)
  async extend(
    @Req() req: AuthenticatedRequest,
    @Param("userId", ParseObjectIdPipe) userId: string,
    @Body() dto: ExtendMembershipDto,
  ) {
    return this.adminMembershipService.extendMembership(
      userId,
      dto.unit,
      dto.amount ?? 1,
      dto.baseDate,
      req.user.userId,
    );
  }

  @Post("members/:userId/revoke")
  @Throttle({ medium: { ttl: 60000, limit: 10 } })
  @HttpCode(HttpStatus.OK)
  async revoke(
    @Req() req: AuthenticatedRequest,
    @Param("userId", ParseObjectIdPipe) userId: string,
  ) {
    return this.adminMembershipService.revokeMembership(
      userId,
      req.user.userId,
    );
  }

  @Get("refunds")
  async listPendingRefunds() {
    return this.adminMembershipService.listPendingRefunds();
  }

  @Post("refunds/:userId/approve")
  @Throttle({ medium: { ttl: 60000, limit: 10 } })
  @HttpCode(HttpStatus.OK)
  async approveRefund(
    @Req() req: AuthenticatedRequest,
    @Param("userId", ParseObjectIdPipe) userId: string,
  ) {
    return this.adminMembershipService.approveRefund(userId, req.user.userId);
  }

  @Post("refunds/:userId/reject")
  @Throttle({ medium: { ttl: 60000, limit: 10 } })
  @HttpCode(HttpStatus.OK)
  async rejectRefund(
    @Req() req: AuthenticatedRequest,
    @Param("userId", ParseObjectIdPipe) userId: string,
    @Body() dto: RejectRefundDto,
  ) {
    return this.adminMembershipService.rejectRefund(
      userId,
      dto.reason,
      req.user.userId,
    );
  }

  @Get("savings/extensions")
  async listSavingsExtensions(@Query("limit") limit?: string) {
    return this.adminMembershipService.listSavingsExtensions(limit);
  }

  @Post("savings/extensions/:planId/review")
  @Throttle({ medium: { ttl: 60000, limit: 10 } })
  @HttpCode(HttpStatus.OK)
  async reviewSavingsExtension(
    @Req() req: AuthenticatedRequest,
    @Param("planId", ParseObjectIdPipe) planId: string,
    @Body() dto: ReviewSavingsExtensionDto,
  ) {
    return this.adminMembershipService.reviewSavingsExtension(
      planId,
      dto,
      req.user.userId,
    );
  }

  @Get("savings/refunds")
  async listSavingsRefundsConsole(@Query("limit") limit?: string) {
    return this.adminMembershipService.listSavingsRefundsConsole(limit);
  }

  @Post("savings/refunds/:requestId/console-review")
  @Throttle({ medium: { ttl: 60000, limit: 10 } })
  @HttpCode(HttpStatus.OK)
  async reviewSavingsRefundConsole(
    @Req() req: AuthenticatedRequest,
    @Param("requestId", ParseObjectIdPipe) requestId: string,
    @Body() dto: ReviewSavingsRefundConsoleDto,
  ) {
    return this.adminMembershipService.reviewSavingsRefundConsole(
      requestId,
      dto,
      req.user.userId,
    );
  }

  @Get(["savings/refunds/queue", "savings/queue"])
  @UseGuards(SuperAdminGuard)
  async getSavingsRefundsQueue(@Query("limit") limit?: string) {
    const [financeReviewPending, legalEscalationsPending] = await Promise.all([
      this.adminMembershipService.listSavingsRefundsFinance(limit),
      this.adminMembershipService.listSavingsLegalEscalations(limit),
    ]);
    return {
      financeReviewPending,
      legalEscalationsPending,
    };
  }

  @Get("savings/finance-refunds")
  @UseGuards(SuperAdminGuard)
  async listSavingsRefundsFinance(@Query("limit") limit?: string) {
    return this.adminMembershipService.listSavingsRefundsFinance(limit);
  }

  @Post("savings/refunds/:requestId/finance-review")
  @UseGuards(SuperAdminGuard)
  @Throttle({ medium: { ttl: 60000, limit: 10 } })
  @HttpCode(HttpStatus.OK)
  async reviewSavingsRefundFinance(
    @Req() req: AuthenticatedRequest,
    @Param("requestId", ParseObjectIdPipe) requestId: string,
    @Body() dto: ReviewSavingsRefundFinanceDto,
  ) {
    return this.adminMembershipService.reviewSavingsRefundFinance(
      requestId,
      dto,
      req.user.userId,
    );
  }

  @Get("savings/legal-escalations")
  @UseGuards(SuperAdminGuard)
  async listSavingsLegalEscalations(@Query("limit") limit?: string) {
    return this.adminMembershipService.listSavingsLegalEscalations(limit);
  }

  @Post("savings/refunds/:requestId/legal-review")
  @UseGuards(SuperAdminGuard)
  @Throttle({ medium: { ttl: 60000, limit: 10 } })
  @HttpCode(HttpStatus.OK)
  async reviewSavingsLegal(
    @Req() req: AuthenticatedRequest,
    @Param("requestId", ParseObjectIdPipe) requestId: string,
    @Body() dto: ReviewSavingsLegalDto,
  ) {
    return this.adminMembershipService.reviewSavingsLegal(
      requestId,
      dto,
      req.user.userId,
    );
  }
}
