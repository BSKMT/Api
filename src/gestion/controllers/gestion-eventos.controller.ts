import {
  Controller,
  Get,
  Post,
  Put,
  Patch,
  Param,
  Query,
  Body,
  Req,
  UseGuards,
  HttpCode,
  HttpStatus,
  NotFoundException,
  BadRequestException,
} from "@nestjs/common";
import type { Request } from "express";
import { InjectModel } from "@nestjs/mongoose";
import { Model } from "mongoose";
import { SessionGuard } from "../../auth/session.guard";
import { GestionGuard } from "../../common/guards/gestion.guard";
import { RequireSubroles } from "../../common/decorators/subroles.decorator";
import {
  User,
  UserDocument,
  UserSubrole,
} from "../../users/schemas/user.schema";
import { Event, EventDocument } from "../../events/schemas/event.schema";
import {
  EventRegistration,
  EventRegistrationDocument,
} from "../../events/schemas/event-registration.schema";
import { ParseObjectIdPipe } from "../../common/pipes/parse-object-id.pipe";
import { buildCheckInFilter } from "../services/gestion-checkin.helpers";
import {
  fetchEnrichedEventRegistrations,
  validateEventCheckInPrerequisites,
  applyEventCheckIn,
  authorizeEventCoordinator,
  isEventLeaderOrAdmin,
} from "../services/gestion-eventos.helpers";
import { processEventScanCheckIn } from "../services/gestion-eventos-scan.helpers";
import type { GestionActor } from "../services/gestion-cursos.helpers";
import { ensureString } from "../../common/utils/sanitize-query.util";
import { IsString, IsNotEmpty, IsOptional, MaxLength } from "class-validator";

export class ScanEventCheckInDto {
  @IsOptional()
  @IsString()
  @MaxLength(100)
  eventId?: string;

  @IsNotEmpty()
  @IsString()
  @MaxLength(500)
  codeOrQr!: string;
}

interface AuthenticatedGestionRequest extends Request {
  user: GestionActor;
}

@Controller("gestion/eventos")
@UseGuards(SessionGuard, GestionGuard)
@RequireSubroles(
  UserSubrole.LIDER_EVENTOS,
  UserSubrole.GESTOR_EVENTOS,
  UserSubrole.GESTOR_CAMPO,
)
export class GestionEventosController {
  constructor(
    @InjectModel(Event.name)
    private readonly eventModel: Model<EventDocument>,
    @InjectModel(EventRegistration.name)
    private readonly registrationModel: Model<EventRegistrationDocument>,
    @InjectModel(User.name)
    private readonly userModel: Model<UserDocument>,
  ) {}

  @Get("events")
  async listEvents(@Req() req: AuthenticatedGestionRequest) {
    // AUD-L02: Scope event listing to coordinatorId for non-leader gestores.
    const filter = isEventLeaderOrAdmin(req.user)
      ? {}
      : { coordinatorId: req.user.userId };
    const events = await this.eventModel
      .find(filter)
      .select(
        "_id slug title date endDate location meetingPoint meetingTime departureTime registeredCount maxCapacity coordinatorId coordinatorName coordinatorEmail status",
      )
      .sort({ date: -1 })
      .limit(50)
      .lean();
    return { events };
  }

  @Get("registrations/:eventId")
  async listRegistrations(
    @Param("eventId", ParseObjectIdPipe) eventId: string,
    @Req() req: AuthenticatedGestionRequest,
    @Query("search") search?: unknown,
  ) {
    return fetchEnrichedEventRegistrations(
      eventId,
      ensureString(search),
      this.eventModel,
      this.registrationModel,
      this.userModel,
      req.user,
    );
  }

  @Post("scan-checkin")
  @HttpCode(HttpStatus.OK)
  async scanCheckIn(
    @Req() req: AuthenticatedGestionRequest,
    @Body() dto: ScanEventCheckInDto,
  ) {
    const checkInFilter = buildCheckInFilter(dto.codeOrQr, "EVENT");
    const reg = await this.registrationModel.findOne(checkInFilter);
    if (!reg) {
      throw new NotFoundException(
        "No se encontró ninguna inscripción con este código o QR.",
      );
    }

    const rawReg = reg as unknown as Record<string, unknown>;
    const eventFilter = rawReg.eventId
      ? { $or: [{ _id: rawReg.eventId }, { slug: reg.eventSlug }] }
      : { slug: reg.eventSlug };
    const event = await this.eventModel.findOne(eventFilter);
    if (!event) {
      throw new NotFoundException(
        "El evento asociado a esta inscripción no fue encontrado.",
      );
    }

    // AUD-M06: Authorize coordinator BEFORE checking eventId mismatch to prevent cross-event title oracle.
    authorizeEventCoordinator(event, req.user);

    if (dto.eventId && String(event._id) !== String(dto.eventId)) {
      throw new BadRequestException(
        `Este ticket pertenece al evento "${event.title}", no al evento seleccionado.`,
      );
    }

    validateEventCheckInPrerequisites(event, reg);

    const userDoc = await this.userModel
      .findById(reg.userId)
      .select("email profile contractorInfo")
      .lean();

    return processEventScanCheckIn(
      this.registrationModel,
      reg,
      userDoc,
      req.user,
    );
  }

  @Post("check-in/:id")
  @Put("check-in/:id")
  @Patch("check-in/:id")
  @HttpCode(HttpStatus.OK)
  async checkIn(
    @Param("id", ParseObjectIdPipe) id: string,
    @Req() req: AuthenticatedGestionRequest,
  ) {
    const reg = await this.registrationModel.findById(id);
    if (!reg) {
      throw new NotFoundException("Inscripción no encontrada");
    }

    const rawReg = reg as unknown as Record<string, unknown>;
    const eventFilter = rawReg.eventId
      ? { $or: [{ _id: rawReg.eventId }, { slug: reg.eventSlug }] }
      : { slug: reg.eventSlug };
    const event = await this.eventModel.findOne(eventFilter);
    if (!event) {
      throw new NotFoundException("Evento asociado no encontrado");
    }

    authorizeEventCoordinator(event, req.user);
    validateEventCheckInPrerequisites(event, reg);
    const { updated } = await applyEventCheckIn(
      this.registrationModel,
      reg,
      req.user,
    );
    if (!updated) {
      const latest = await this.registrationModel.findById(reg._id);
      if (latest?.status === "CANCELLED") {
        throw new BadRequestException(
          "No se puede confirmar asistencia de una inscripción cancelada.",
        );
      }
      return {
        success: false,
        alreadyCheckedIn: true,
        message: "La asistencia de este piloto ya fue confirmada previamente.",
        registration: latest ?? reg,
      };
    }

    return {
      success: true,
      alreadyCheckedIn: false,
      message: "Piloto registrado y asistencia confirmada en campo.",
      registration: updated,
    };
  }
}
