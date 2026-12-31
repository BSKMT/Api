import { IsString, IsNotEmpty, IsOptional, MaxLength } from "class-validator";

export class ScanCourseCheckInDto {
  @IsOptional()
  @IsString()
  @MaxLength(100)
  courseSlug?: string;

  @IsNotEmpty()
  @IsString()
  @MaxLength(500)
  codeOrQr!: string;
}
