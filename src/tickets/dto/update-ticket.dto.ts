import {
  IsEnum,
  IsString,
  IsArray,
  IsMongoId,
  ArrayMaxSize,
  MaxLength,
} from "class-validator";
import { TicketStatus, TicketPriority } from "../schemas/ticket.schema";

export class UpdateTicketStatusDto {
  @IsEnum(TicketStatus)
  status!: TicketStatus;
}

export class UpdateTicketPriorityDto {
  @IsEnum(TicketPriority)
  priority!: TicketPriority;
}

export class AssignTicketDto {
  @IsMongoId()
  assignedToUserId!: string;
}

export class UpdateTicketTagsDto {
  @IsArray()
  @ArrayMaxSize(20)
  @IsString({ each: true })
  @MaxLength(50, { each: true })
  tags!: string[];
}
