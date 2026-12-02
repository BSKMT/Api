import {
  Controller,
  Get,
  Put,
  Patch,
  Post,
  Delete,
  Body,
  Req,
  Param,
  UseGuards,
  HttpCode,
  HttpStatus,
  Res,
} from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import type { Request, Response } from "express";
import { SettingsService } from "./settings.service";
import { SessionGuard } from "../auth/session.guard";
import { UpdateSettingsDto } from "./dto/update-settings.dto";
import { ChangePasswordDto } from "./dto/security.dto";
import { DeleteAccountDto } from "./dto/delete-account.dto";
import { extractSessionTokenFromCookieHeader } from "../auth/better-auth-cookie.helper";

function getCurrentToken(req: Request): string {
  return extractSessionTokenFromCookieHeader(req.headers.cookie) ?? "";
}

@Controller("settings")
@UseGuards(SessionGuard)
export class SettingsController {
  constructor(private readonly settingsService: SettingsService) {}

  @Get()
  async getSettings(@Req() req: Request) {
    const user = (req as Request & { user: { userId: string } }).user;
    return this.settingsService.getSettings(user.userId);
  }

  @Put()
  @Patch()
  async updateSettings(@Req() req: Request, @Body() dto: UpdateSettingsDto) {
    const user = (req as Request & { user: { userId: string } }).user;
    return this.settingsService.updateSettings(
      user.userId,
      dto as unknown as Record<string, unknown>,
    );
  }

  @Get("sessions")
  async getSessions(@Req() req: Request) {
    const user = (
      req as Request & {
        user: {
          userId: string;
          email: string;
          betterAuthId: string;
          sessionToken?: string;
          sessionId?: string;
        };
      }
    ).user;
    const token = user.sessionToken || getCurrentToken(req);
    return this.settingsService.getSessions(
      user.userId,
      user.betterAuthId,
      token,
    );
  }

  @Delete("sessions/:id")
  @HttpCode(HttpStatus.OK)
  async revokeSession(@Req() req: Request, @Param("id") id: string) {
    const user = (req as Request & { user: { betterAuthId: string } }).user;
    return this.settingsService.revokeSession(id, user.betterAuthId);
  }

  @Delete("sessions")
  @HttpCode(HttpStatus.OK)
  async revokeAllOtherSessions(@Req() req: Request) {
    const user = (
      req as Request & {
        user: { betterAuthId: string; sessionToken?: string };
      }
    ).user;
    const token = user.sessionToken || getCurrentToken(req);
    return this.settingsService.revokeAllOtherSessions(
      user.betterAuthId,
      token,
    );
  }

  @Post("change-password")
  @Throttle({ medium: { ttl: 60000, limit: 3 } })
  @HttpCode(HttpStatus.OK)
  async changePassword(@Req() req: Request, @Body() dto: ChangePasswordDto) {
    return this.settingsService.changePassword(
      req,
      dto.currentPassword,
      dto.newPassword,
    );
  }

  @Post(["delete-account", "request-deletion"])
  @Throttle({ medium: { ttl: 60000, limit: 3 } })
  @HttpCode(HttpStatus.OK)
  async requestDeletion(@Req() req: Request, @Body() dto: DeleteAccountDto) {
    const user = (
      req as Request & {
        user: { userId: string; sessionToken?: string };
      }
    ).user;
    const currentToken = user.sessionToken || getCurrentToken(req);
    return this.settingsService.requestAccountDeletion(
      user.userId,
      dto.reason,
      dto.password,
      currentToken,
    );
  }

  @Delete(["delete-account", "cancel-deletion"])
  @Throttle({ default: { ttl: 60000, limit: 3 } })
  async cancelDeletion(@Req() req: Request) {
    const user = (req as Request & { user: { userId: string } }).user;
    return this.settingsService.cancelDeletionRequest(user.userId);
  }

  @Get("deletion-status")
  async deletionStatus(@Req() req: Request) {
    const user = (req as Request & { user: { userId: string } }).user;
    return this.settingsService.getDeletionStatus(user.userId);
  }

  @Get("data-export")
  @Throttle({ medium: { ttl: 60000, limit: 3 } })
  async exportData(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const user = (req as Request & { user: { userId: string } }).user;
    const data = await this.settingsService.exportUserData(user.userId);
    res.setHeader("Content-Type", "application/json");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="bskmt-data-export-${Date.now()}.json"`,
    );
    return data;
  }
}
