import {
  Injectable,
  Logger,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
} from "@nestjs/common";
import { InjectModel } from "@nestjs/mongoose";
import { Model } from "mongoose";
import {
  Ticket,
  TicketDocument,
  TicketStatus,
  TicketPriority,
  TicketChannel,
} from "./schemas/ticket.schema";
import { CreateTicketDto } from "./dto/create-ticket.dto";
import { TicketReplyDto } from "./dto/ticket-reply.dto";
import { TicketQueryDto } from "./dto/ticket-query.dto";
import { sendTicketReplyNotifications } from "./helpers/ticket-notification.helper";
import {
  applyTicketReply,
  applyTicketStatus,
  applyTicketPriority,
  extractUserName,
} from "./helpers/ticket-actions.helper";
import { executeCreateTicket } from "./helpers/ticket-creation.helper";
import { processInboundMessage } from "./helpers/ticket-inbound.helper";
import {
  queryTickets,
  findTicketById,
  findTicketsForUser,
} from "./helpers/ticket-queries.helper";
import { aggregateTicketStats } from "./helpers/ticket-stats.helper";
import { BirdEmailService } from "../bird/bird-email.service";
import { BirdContactService } from "../bird/bird-contact.service";
import { BirdSmsService } from "../bird/bird-sms.service";
import { BirdWhatsappService } from "../bird/bird-whatsapp.service";
import { BirdRealtimeService } from "../bird/bird-realtime.service";
import { UsersService } from "../users/users.service";
import { UserRole, UserSubrole } from "../users/schemas/user.schema";

const SUPPORT_ELIGIBLE_ROLES = new Set<string>([
  UserRole.ADMIN,
  UserRole.MODERATOR,
]);

const SUPPORT_ELIGIBLE_SUBROLES = new Set<string>([
  UserSubrole.GESTOR_ATENCION_MIEMBRO,
  UserSubrole.LIDER_ATENCION_MIEMBRO,
  UserSubrole.GESTOR_OFICINA,
  UserSubrole.LIDER_COMUNIDAD,
]);

function assertAssigneeEligible(
  assignee: { role?: string; subrol?: string | null; isActive?: boolean },
  actorRole?: string,
): void {
  if (assignee.isActive === false) {
    throw new BadRequestException("El usuario asignado está inactivo");
  }

  const targetRole = (assignee.role || "").toLowerCase();
  const callerRole = (actorRole || "").toLowerCase();

  if (targetRole === String(UserRole.SUPERADMIN)) {
    if (callerRole !== String(UserRole.SUPERADMIN)) {
      throw new ForbiddenException(
        "Solo un Superadministrador puede asignar tickets a una cuenta de Superadministrador.",
      );
    }
    return;
  }

  const hasEligibleRole = SUPPORT_ELIGIBLE_ROLES.has(targetRole);
  const hasEligibleSubrole =
    typeof assignee.subrol === "string" &&
    SUPPORT_ELIGIBLE_SUBROLES.has(assignee.subrol);
  const isSupportGestor =
    targetRole === String(UserRole.GESTOR) && hasEligibleSubrole;

  if (!hasEligibleRole && !isSupportGestor && !hasEligibleSubrole) {
    throw new BadRequestException(
      "El usuario seleccionado no posee un rol de soporte válido para asignación de tickets.",
    );
  }
}

@Injectable()
export class TicketsService {
  private readonly logger = new Logger(TicketsService.name);

  constructor(
    @InjectModel(Ticket.name)
    private readonly ticketModel: Model<TicketDocument>,
    private readonly birdEmailService: BirdEmailService,
    private readonly birdContactService: BirdContactService,
    private readonly usersService: UsersService,
    private readonly birdSmsService: BirdSmsService,
    private readonly birdWhatsappService: BirdWhatsappService,
    private readonly birdRealtimeService: BirdRealtimeService,
  ) {}

  async createTicket(
    dto: CreateTicketDto,
    actor?: { userId?: string; name?: string; email?: string },
    clientIp?: string,
  ): Promise<TicketDocument> {
    return executeCreateTicket(
      dto,
      {
        ticketModel: this.ticketModel,
        birdEmailService: this.birdEmailService,
        birdContactService: this.birdContactService,
        birdSmsService: this.birdSmsService,
        birdWhatsappService: this.birdWhatsappService,
        birdRealtimeService: this.birdRealtimeService,
        usersService: this.usersService,
        logger: this.logger,
      },
      actor,
      clientIp,
    );
  }

  async replyTicket(
    ticketId: string,
    dto: TicketReplyDto,
    actor: { userId: string; name: string; email: string; isAgent: boolean },
  ): Promise<TicketDocument> {
    const ticket = await this.ticketModel.findById(ticketId);
    if (!ticket) {
      throw new NotFoundException("Ticket de soporte no encontrado");
    }

    const { isInternal } = applyTicketReply(ticket, dto, actor);
    if (actor.isAgent) {
      void sendTicketReplyNotifications(
        {
          birdEmailService: this.birdEmailService,
          birdSmsService: this.birdSmsService,
          birdWhatsappService: this.birdWhatsappService,
          birdRealtimeService: this.birdRealtimeService,
          usersService: this.usersService,
          logger: this.logger,
        },
        ticket,
        dto.content,
        actor.name,
        {
          isInternal,
          sendEmail: dto.sendEmail,
          sendSms: dto.sendSms,
          sendWhatsapp: dto.sendWhatsapp,
        },
      );
    }
    return ticket.save();
  }

  async handleInboundMessage(params: {
    channel: TicketChannel;
    from: string;
    to: string;
    text: string;
    senderName?: string;
    messageId?: string;
    emailAuthenticated?: boolean;
  }): Promise<TicketDocument> {
    return processInboundMessage(params, {
      ticketModel: this.ticketModel,
      usersService: this.usersService,
      birdWhatsappService: this.birdWhatsappService,
      birdSmsService: this.birdSmsService,
      birdRealtimeService: this.birdRealtimeService,
      logger: this.logger,
    });
  }

  async countRecentWebContactTickets(
    email: string,
    windowMs: number,
  ): Promise<number> {
    const normalizedEmail = email.trim().toLowerCase();
    const since = new Date(Date.now() - windowMs);
    const res = this.ticketModel.countDocuments({
      channel: TicketChannel.WEB_CONTACT,
      "customer.email": normalizedEmail,
      createdAt: { $gte: since },
    });
    return typeof res?.exec === "function" ? res.exec() : res;
  }

  async updateStatus(
    ticketId: string,
    status: TicketStatus,
    actorName: string,
  ): Promise<TicketDocument> {
    const ticket = await this.ticketModel.findById(ticketId);
    if (!ticket) throw new NotFoundException("Ticket no encontrado");
    applyTicketStatus(ticket, status, actorName);
    return ticket.save();
  }

  async updatePriority(
    ticketId: string,
    priority: TicketPriority,
    actorName: string,
  ): Promise<TicketDocument> {
    const ticket = await this.ticketModel.findById(ticketId);
    if (!ticket) throw new NotFoundException("Ticket no encontrado");
    applyTicketPriority(ticket, priority, actorName);
    return ticket.save();
  }

  async assignTicket(
    ticketId: string,
    assigneeUserId: string,
    actorName: string,
    actorRole?: string,
  ): Promise<TicketDocument> {
    const ticket = await this.ticketModel.findById(ticketId);
    if (!ticket) throw new NotFoundException("Ticket no encontrado");

    const assignee = await this.usersService.findById(assigneeUserId);
    if (!assignee) {
      throw new NotFoundException("Usuario asignado no encontrado");
    }
    assertAssigneeEligible(assignee, actorRole);

    ticket.assignedTo = {
      userId: String(assignee._id),
      name: extractUserName(assignee),
      email: assignee.email,
    };
    if (ticket.status === TicketStatus.NUEVO) {
      ticket.status = TicketStatus.ABIERTO;
    }
    ticket.auditLog.push({
      action: "ticket_assigned",
      performedBy: actorName,
      details: { assigneeName: ticket.assignedTo.name },
      timestamp: new Date(),
    });
    return ticket.save();
  }

  async findAll(query: TicketQueryDto): Promise<{
    tickets: TicketDocument[];
    total: number;
    page: number;
    limit: number;
  }> {
    return queryTickets(this.ticketModel, query);
  }

  async findById(
    ticketId: string,
    isStaffOrAdmin: boolean,
  ): Promise<TicketDocument> {
    return findTicketById(this.ticketModel, ticketId, isStaffOrAdmin);
  }

  async findForUser(userId: string): Promise<TicketDocument[]> {
    return findTicketsForUser(this.ticketModel, userId);
  }

  async getStats(): Promise<Record<string, unknown>> {
    return aggregateTicketStats(this.ticketModel);
  }

  async deleteTicket(ticketId: string): Promise<{ deleted: boolean }> {
    const res = await this.ticketModel.findByIdAndDelete(ticketId).exec();
    if (!res) throw new NotFoundException("Ticket no encontrado");
    return { deleted: true };
  }
}
