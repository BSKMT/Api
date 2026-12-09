import {
  Body,
  Controller,
  Get,
  Post,
  Put,
  Patch,
  Delete,
  Param,
  Query,
  Req,
  UseGuards,
  HttpCode,
  HttpStatus,
} from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import { Type } from "class-transformer";
import { IsInt, Matches, Max, Min } from "class-validator";
import type { Request } from "express";
import { SessionGuard } from "../auth/session.guard";
import { Public } from "../common/decorators";
import { InternalEdgeSecretGuard } from "../common/guards/internal-edge-secret.guard";
import { NotificationsService } from "./notifications.service";
import { ParseObjectIdPipe } from "../common/pipes/parse-object-id.pipe";

class RenewalReminderDto {
  @Matches(/^[a-fA-F0-9]{24}$/, { message: "userId inválido" })
  userId!: string;

  @Matches(/^[a-zA-Z0-9_-]{1,64}$/, { message: "membershipId inválido" })
  membershipId!: string;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(365)
  daysLeft!: number;
}

interface AuthenticatedRequest extends Request {
  user: { userId: string };
}

/**
 * NotificationsController - Endpoints REST para notificaciones a nivel de sistema.
 * Todas las rutas requieren sesión y se sirven bajo /api/notifications.
 */
@Controller("notifications")
@UseGuards(SessionGuard)
export class NotificationsController {
  constructor(private readonly notificationsService: NotificationsService) {}

  @Get()
  async listNotifications(
    @Req() req: AuthenticatedRequest,
    @Query("limit") limit?: string,
    @Query("unread") unread?: string,
  ) {
    const { userId } = req.user;
    const onlyUnread = unread === "true" || unread === "1";
    const limitNum = limit ? Number.parseInt(limit, 10) : undefined;
    const items = await this.notificationsService.getByUser(userId, {
      limit: Number.isFinite(limitNum) ? limitNum : undefined,
      onlyUnread,
    });
    const unreadCount = await this.notificationsService.countUnread(userId);
    return { items, unreadCount };
  }

  @Post("read-all")
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { ttl: 60000, limit: 10 } })
  async markAllRead(@Req() req: AuthenticatedRequest) {
    const { userId } = req.user;
    const result = await this.notificationsService.markAllRead(userId);
    return result;
  }

  @Post(":id/read")
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { ttl: 60000, limit: 20 } })
  // B-9: Validate notificationId is a valid ObjectId
  async markAsRead(
    @Req() req: AuthenticatedRequest,
    @Param("id", ParseObjectIdPipe) notificationId: string,
  ) {
    const { userId } = req.user;
    return this.notificationsService.markAsRead(userId, notificationId);
  }

  @Patch(":id/read")
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { ttl: 60000, limit: 20 } })
  async markAsReadPatch(
    @Req() req: AuthenticatedRequest,
    @Param("id", ParseObjectIdPipe) notificationId: string,
  ) {
    return this.markAsRead(req, notificationId);
  }

  @Put(":id/read")
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { ttl: 60000, limit: 20 } })
  async markAsReadPut(
    @Req() req: AuthenticatedRequest,
    @Param("id", ParseObjectIdPipe) notificationId: string,
  ) {
    return this.markAsRead(req, notificationId);
  }

  @Public()
  @UseGuards(InternalEdgeSecretGuard)
  @Post("renewal-reminder")
  @HttpCode(HttpStatus.OK)
  @Throttle({
    default: { ttl: 60000, limit: 120 },
    short: { ttl: 1000, limit: 20 },
    medium: { ttl: 10000, limit: 60 },
    long: { ttl: 60000, limit: 120 },
  })
  async sendRenewalReminder(@Body() dto: RenewalReminderDto) {
    return this.notificationsService.sendRenewalReminder(
      dto.userId,
      dto.membershipId,
      dto.daysLeft,
    );
  }

  @Delete(":id")
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { ttl: 60000, limit: 20 } })
  async deleteNotification(
    @Req() req: AuthenticatedRequest,
    @Param("id", ParseObjectIdPipe) notificationId: string,
  ) {
    const { userId } = req.user;
    return this.notificationsService.deleteNotification(userId, notificationId);
  }
}
