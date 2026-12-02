import { BadRequestException, ForbiddenException } from "@nestjs/common";
import { Model } from "mongoose";
import { randomUUID } from "node:crypto";
import {
  TicketDocument,
  TicketStatus,
  TicketPriority,
} from "../schemas/ticket.schema";
import { TicketReplyDto } from "../dto/ticket-reply.dto";
import { UserRole, UserSubrole } from "../../users/schemas/user.schema";

const MAX_TICKET_MESSAGES = 200;

const ELIGIBLE_SUPPORT_ROLES = new Set<string>([
  UserRole.ADMIN,
  UserRole.SUPERADMIN,
  UserRole.MODERATOR,
]);

const ELIGIBLE_SUPPORT_SUBROLES = new Set<string>([
  UserSubrole.GESTOR_ATENCION_MIEMBRO,
  UserSubrole.LIDER_ATENCION_MIEMBRO,
  UserSubrole.GESTOR_OFICINA,
  UserSubrole.LIDER_COMUNIDAD,
]);

export function assertEligibleTicketAssignee(
  assignee: {
    isActive?: boolean;
    role?: string | null;
    subrol?: string | null;
  },
  actorRole?: string,
): void {
  if (assignee.isActive === false) {
    throw new BadRequestException(
      "No se puede asignar el ticket a un usuario inactivo",
    );
  }

  const assigneeRole = (assignee.role ?? "").toLowerCase();
  const assigneeSubrol = (assignee.subrol ?? "").toLowerCase();
  const callerRole = (actorRole ?? "").toLowerCase();

  if (
    assigneeRole === (UserRole.SUPERADMIN as string) &&
    callerRole !== (UserRole.SUPERADMIN as string)
  ) {
    throw new ForbiddenException(
      "Solo un Superadministrador puede asignar tickets a un Superadministrador",
    );
  }

  const isRegularMember =
    assigneeRole === (UserRole.USER as string) ||
    assigneeRole === (UserRole.MEMBER as string);
  const isEligibleRole = ELIGIBLE_SUPPORT_ROLES.has(assigneeRole);
  const isEligibleSubrole =
    !isRegularMember && ELIGIBLE_SUPPORT_SUBROLES.has(assigneeSubrol);

  if (!isEligibleRole && !isEligibleSubrole) {
    throw new BadRequestException(
      "El usuario seleccionado no tiene un rol o subrol elegible para soporte",
    );
  }
}

async function findExistingMaxTicketSeq(
  ticketModel: Model<TicketDocument>,
  year: number,
): Promise<number | null> {
  if (typeof ticketModel.findOne !== "function") return null;
  try {
    const query = ticketModel
      .findOne({ ticketNumber: new RegExp(`^TK-${year}-`) })
      .sort({ createdAt: -1, _id: -1 })
      .select("ticketNumber");
    const lastTicket = (
      typeof query?.lean === "function" ? await query.lean() : await query
    ) as { ticketNumber?: string } | null;

    if (lastTicket?.ticketNumber) {
      const parts = lastTicket.ticketNumber.split("-");
      const parsed = Number.parseInt(parts[2], 10);
      if (!Number.isNaN(parsed)) {
        return parsed;
      }
    }
  } catch {
    // Fallback to countDocuments
  }
  return null;
}

async function nextAtomicCounterSequence(
  ticketModel: Model<TicketDocument>,
  year: number,
): Promise<number | null> {
  const db = (
    ticketModel as unknown as {
      db?: {
        collection?: (name: string) => {
          findOne: (filter: Record<string, unknown>) => Promise<unknown>;
          insertOne: (doc: Record<string, unknown>) => Promise<unknown>;
          findOneAndUpdate: (
            filter: Record<string, unknown>,
            update: Record<string, unknown>,
            options: Record<string, unknown>,
          ) => Promise<unknown>;
        };
      };
    }
  ).db;
  if (typeof db?.collection !== "function") return null;

  try {
    const counters = db.collection("counters");
    const counterId = `ticket_seq_${year}`;
    const existingCounter = await counters.findOne({ _id: counterId });
    if (!existingCounter) {
      const maxExisting = await findExistingMaxTicketSeq(ticketModel, year);
      const seedSeq = Math.max(maxExisting ?? 1000, 1000);
      await counters
        .insertOne({ _id: counterId, seq: seedSeq })
        .catch(() => {});
    }

    const res = (await counters.findOneAndUpdate(
      { _id: counterId },
      { $inc: { seq: 1 } },
      { upsert: true, returnDocument: "after" },
    )) as { seq?: number; value?: { seq?: number } } | null;

    const seq = res?.seq ?? res?.value?.seq;
    if (typeof seq === "number" && Number.isFinite(seq) && seq >= 1) {
      return seq;
    }
  } catch {
    // Fallback to legacy query-based sequence generation
  }
  return null;
}

export async function generateTicketNumber(
  ticketModel: Model<TicketDocument>,
): Promise<string> {
  const year = new Date().getFullYear();

  const atomicSeq = await nextAtomicCounterSequence(ticketModel, year);
  if (atomicSeq !== null) {
    const sequence = String(atomicSeq).padStart(5, "0");
    return `TK-${year}-${sequence}`;
  }

  const maxExisting = await findExistingMaxTicketSeq(ticketModel, year);
  if (maxExisting !== null) {
    const sequence = String(maxExisting + 1).padStart(5, "0");
    return `TK-${year}-${sequence}`;
  }

  let nextSeq = 1001;
  if (typeof ticketModel.countDocuments === "function") {
    const res = ticketModel.countDocuments();
    const count =
      typeof res?.exec === "function" ? await res.exec() : await res;
    nextSeq = Number(count) + 1001;
  }
  const sequence = String(nextSeq).padStart(5, "0");
  return `TK-${year}-${sequence}`;
}

export function isDuplicateTicketNumberError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const mongoErr = err as {
    code?: number;
    keyPattern?: Record<string, unknown>;
  };
  return (
    mongoErr.code === 11000 &&
    (!mongoErr.keyPattern || "ticketNumber" in mongoErr.keyPattern)
  );
}

export function applyTicketReply(
  ticket: TicketDocument,
  dto: TicketReplyDto,
  actor: { userId: string; name: string; email: string; isAgent: boolean },
): { isInternal: boolean } {
  if (!actor.isAgent && ticket.status === TicketStatus.CERRADO) {
    throw new BadRequestException(
      "No puedes responder a un ticket cerrado. Crea una nueva solicitud si necesitas ayuda adicional.",
    );
  }
  if (ticket.messages.length >= MAX_TICKET_MESSAGES) {
    throw new BadRequestException(
      "Este ticket ha alcanzado el límite máximo de mensajes permitidos.",
    );
  }

  const isInternal = Boolean(dto.isInternalNote && actor.isAgent);
  const senderType: "agent" | "customer" = actor.isAgent ? "agent" : "customer";
  const newMessage = {
    messageId: randomUUID(),
    sender: senderType,
    senderName: actor.name,
    senderEmail: actor.email,
    content: dto.content,
    isInternalNote: isInternal,
    createdAt: new Date(),
  };

  ticket.messages.push(newMessage);

  if (actor.isAgent && !isInternal) {
    ticket.sla.firstRespondedAt ??= new Date();
    if (
      ticket.status === TicketStatus.NUEVO ||
      ticket.status === TicketStatus.ABIERTO
    ) {
      ticket.status = TicketStatus.PENDIENTE;
    }
  } else if (!actor.isAgent) {
    if (
      ticket.status === TicketStatus.PENDIENTE ||
      ticket.status === TicketStatus.RESUELTO
    ) {
      ticket.status = TicketStatus.ABIERTO;
    }
  }

  ticket.auditLog.push({
    action: isInternal ? "internal_note_added" : "reply_sent",
    performedBy: actor.name,
    timestamp: new Date(),
  });

  return { isInternal };
}

export function applyTicketStatus(
  ticket: TicketDocument,
  status: TicketStatus,
  actorName: string,
): void {
  const prev = ticket.status;
  ticket.status = status;
  if (status === TicketStatus.RESUELTO || status === TicketStatus.CERRADO) {
    ticket.sla.resolvedAt = new Date();
  }
  ticket.auditLog.push({
    action: "status_changed",
    performedBy: actorName,
    details: { from: prev, to: status },
    timestamp: new Date(),
  });
}

export function applyTicketPriority(
  ticket: TicketDocument,
  priority: TicketPriority,
  actorName: string,
): void {
  const prev = ticket.priority;
  ticket.priority = priority;
  ticket.auditLog.push({
    action: "priority_changed",
    performedBy: actorName,
    details: { from: prev, to: priority },
    timestamp: new Date(),
  });
}

export function extractUserName(
  user?: {
    name?: string;
    email?: string;
    profile?: Record<string, unknown>;
    contractorInfo?: { nombres?: string; apellidos?: string } | null;
  } | null,
  fallback = "Usuario BSKMT",
): string {
  if (!user) return fallback;
  if (user.name) return user.name;
  const personal = user.profile?.["datos-personales"] as
    Record<string, string> | undefined;
  const personalName = [personal?.primerNombre, personal?.primerApellido]
    .filter(Boolean)
    .join(" ");
  if (personalName) return personalName;
  const contractorName = [
    user.contractorInfo?.nombres,
    user.contractorInfo?.apellidos,
  ]
    .filter(Boolean)
    .join(" ");
  if (contractorName) return contractorName;
  return user.email || fallback;
}

function parseStringField(val: unknown): string | undefined {
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (trimmed.length > 0) return trimmed;
  } else if (typeof val === "number") {
    return String(val);
  }
  return undefined;
}

export function extractUserPhone(
  user?: {
    phone?: string | null;
    profile?: Record<string, unknown>;
  } | null,
): string | undefined {
  if (!user) return undefined;
  const directPhone = parseStringField(user.phone);
  if (directPhone) return directPhone;

  const profile = user.profile;
  if (!profile) return undefined;

  const contacto = profile.contacto;
  if (contacto && typeof contacto === "object") {
    const cel = parseStringField((contacto as Record<string, unknown>).celular);
    if (cel) return cel;
  }

  const tel = parseStringField(profile.telefono);
  if (tel) return tel;

  const cel = parseStringField(profile.celular);
  if (cel) return cel;

  return undefined;
}
