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
import { EventCategory, EventStatus } from "../../events/schemas/event.schema";

const ALEGRA_ID_REGEX = /^[A-Za-z0-9_-]{1,64}$/;

export class UpdateEventDto {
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

  @IsDateString()
  @IsOptional()
  date?: string;

  @IsDateString()
  @IsOptional()
  endDate?: string;

  @IsString()
  @MaxLength(300)
  @IsOptional()
  location?: string;

  @IsString()
  @MaxLength(300)
  @IsOptional()
  meetingPoint?: string;

  @IsString()
  @MaxLength(50)
  @IsOptional()
  meetingTime?: string;

  @IsString()
  @MaxLength(50)
  @IsOptional()
  departureTime?: string;

  @IsEnum(EventCategory)
  @IsOptional()
  category?: EventCategory;

  @IsString()
  @MaxLength(100)
  @IsOptional()
  subcategory?: string;

  @IsString()
  @MaxLength(60)
  @IsOptional()
  tag?: string;

  @IsString()
  @MaxLength(60)
  @IsOptional()
  icon?: string;

  @IsString()
  @MaxLength(60)
  @IsOptional()
  difficulty?: string;

  @IsString()
  @MaxLength(80)
  @IsOptional()
  duration?: string;

  @IsString()
  @MaxLength(10000)
  @IsOptional()
  description?: string;

  @IsUrl({ protocols: ["https"], require_protocol: true })
  @MaxLength(500)
  @IsOptional()
  heroImage?: string;

  @IsUrl({ protocols: ["https"], require_protocol: true })
  @MaxLength(500)
  @IsOptional()
  heroImageAvif?: string;

  @IsBoolean()
  @IsOptional()
  membersFree?: boolean;

  @IsNumber()
  @Min(0)
  @Max(100_000_000)
  @IsOptional()
  nonMemberPrice?: number;

  @IsNumber()
  @Min(0)
  @Max(100_000_000)
  @IsOptional()
  memberPrice?: number;

  @IsNumber()
  @Min(0)
  @Max(100)
  @IsOptional()
  memberDiscountPercent?: number;

  @IsNumber()
  @Min(0)
  @Max(100_000_000)
  @IsOptional()
  companionPrice?: number;

  @IsNumber()
  @Min(0)
  @Max(100_000)
  @IsInt()
  @IsOptional()
  maxCapacity?: number;

  @IsEnum(EventStatus)
  @IsOptional()
  status?: EventStatus;

  @IsBoolean()
  @IsOptional()
  featured?: boolean;

  @IsArray()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  @MaxLength(300, { each: true })
  @IsOptional()
  featuresIncluded?: string[];

  @IsString()
  @MaxLength(3000)
  @IsOptional()
  memberDetails?: string;

  @IsArray()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  @MaxLength(300, { each: true })
  @IsOptional()
  memberFeatures?: string[];

  @IsString()
  @MaxLength(3000)
  @IsOptional()
  paidUserDetails?: string;

  @IsArray()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  @MaxLength(300, { each: true })
  @IsOptional()
  paidUserFeatures?: string[];

  @IsString()
  @MaxLength(3000)
  @IsOptional()
  autogestionadoDetails?: string;

  @IsArray()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  @MaxLength(300, { each: true })
  @IsOptional()
  autogestionadoFeatures?: string[];

  @IsObject()
  @IsOptional()
  routeData?: Record<string, unknown>;

  @IsObject()
  @IsOptional()
  metadata?: Record<string, unknown>;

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
