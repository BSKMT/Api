import {
  IsString,
  IsDateString,
  IsEmail,
  IsMongoId,
  IsOptional,
  IsEnum,
  IsNumber,
  IsInt,
  IsBoolean,
  IsArray,
  ArrayMaxSize,
  IsObject,
  IsUrl,
  Matches,
  MinLength,
  MaxLength,
  Min,
  Max,
} from "class-validator";
import {
  CourseLevel,
  CourseFormat,
  CourseStatus,
} from "../../events/schemas/course.schema";

const ALEGRA_ID_REGEX = /^[A-Za-z0-9_-]{1,64}$/;

export class UpdateCourseDto {
  @IsString()
  @MinLength(2)
  @MaxLength(120)
  @Matches(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
  @IsOptional()
  slug?: string;

  @IsString()
  @MinLength(2)
  @MaxLength(200)
  @IsOptional()
  title?: string;

  @IsString()
  @MinLength(2)
  @MaxLength(200)
  @IsOptional()
  subtitle?: string;

  @IsEnum(CourseLevel)
  @IsOptional()
  level?: CourseLevel;

  @IsEnum(CourseFormat)
  @IsOptional()
  format?: CourseFormat;

  @IsString()
  @MaxLength(60)
  @IsOptional()
  icon?: string;

  @IsString()
  @MaxLength(10000)
  @IsOptional()
  description?: string;

  @IsUrl({ protocols: ["https"], require_protocol: true })
  @MaxLength(500)
  @IsOptional()
  heroImage?: string;

  @IsNumber()
  @Min(0)
  @Max(10_000)
  @IsInt()
  @IsOptional()
  durationHours?: number;

  @IsArray()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  @MaxLength(300, { each: true })
  @IsOptional()
  modules?: string[];

  @IsBoolean()
  @IsOptional()
  membersFree?: boolean;

  @IsNumber()
  @Min(1, {
    message:
      "El precio para usuarios particulares (no miembros) debe ser mayor a $0 COP.",
  })
  @Max(100_000_000)
  @IsOptional()
  nonMemberPrice?: number;

  // A8: @Max(100) prevents negative checkout totals
  @IsNumber()
  @Min(0)
  @Max(100)
  @IsOptional()
  memberSemipresencialDiscount?: number;

  @IsNumber()
  @Min(0)
  @Max(100)
  @IsOptional()
  memberPresencialDiscount?: number;

  @IsNumber()
  @Min(0)
  @Max(100_000)
  @IsInt()
  @IsOptional()
  maxCapacity?: number;

  @IsEnum(CourseStatus)
  @IsOptional()
  status?: CourseStatus;

  @IsBoolean()
  @IsOptional()
  featured?: boolean;

  @IsArray()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  @MaxLength(300, { each: true })
  @IsOptional()
  featuresIncluded?: string[];

  @IsObject()
  @IsOptional()
  metadata?: Record<string, unknown>;

  @IsDateString()
  @IsOptional()
  date?: string;

  @IsDateString()
  @IsOptional()
  endDate?: string;

  @IsArray()
  @ArrayMaxSize(100)
  @IsObject({ each: true })
  @IsOptional()
  itinerary?: Array<Record<string, unknown>>;

  @IsMongoId()
  @IsOptional()
  coordinatorId?: string;

  @IsString()
  @MaxLength(150)
  @IsOptional()
  coordinatorName?: string;

  @IsEmail()
  @MaxLength(160)
  @IsOptional()
  coordinatorEmail?: string;

  @IsMongoId()
  @IsOptional()
  branchId?: string;

  @IsString()
  @MaxLength(150)
  @IsOptional()
  branchName?: string;

  @IsString()
  @MaxLength(64)
  @Matches(ALEGRA_ID_REGEX)
  @IsOptional()
  alegraItemId?: string;

  @IsString()
  @MaxLength(64)
  @Matches(ALEGRA_ID_REGEX)
  @IsOptional()
  alegraWarehouseId?: string;

  @IsBoolean()
  @IsOptional()
  alegraSyncEnabled?: boolean;
}
