import { IsString, IsOptional, MaxLength } from "class-validator";

export class SendFriendRequestDto {
  @IsString()
  @MaxLength(64)
  targetMemberNumber!: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  message?: string;
}
