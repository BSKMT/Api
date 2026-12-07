import {
  IsString,
  IsDateString,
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

export class UpdateEventDto {
  @IsString()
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
  @IsOptional()
  location?: string;

  @IsString()
  @IsOptional()
  meetingPoint?: string;

  @IsString()
  @IsOptional()
  meetingTime?: string;

  @IsString()
  @IsOptional()
  departureTime?: string;

  @IsEnum(EventCategory)
  @IsOptional()
  category?: EventCategory;

  @IsString()
  @IsOptional()
  subcategory?: string;

  @IsString()
  @IsOptional()
  tag?: string;

  @IsString()
  @IsOptional()
  icon?: string;

  @IsString()
  @IsOptional()
  difficulty?: string;

  @IsString()
  @IsOptional()
  duration?: string;

  @IsString()
  @IsOptional()
  description?: string;

  @IsUrl({ protocols: ["https"], require_protocol: true })
  @IsOptional()
  heroImage?: string;

  @IsUrl({ protocols: ["https"], require_protocol: true })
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
  @IsOptional()
  memberDetails?: string;

  @IsArray()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  @MaxLength(300, { each: true })
  @IsOptional()
  memberFeatures?: string[];

  @IsString()
  @IsOptional()
  paidUserDetails?: string;

  @IsArray()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  @MaxLength(300, { each: true })
  @IsOptional()
  paidUserFeatures?: string[];

  @IsString()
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

  @IsString()
  @IsOptional()
  coordinatorId?: string;

  @IsString()
  @IsOptional()
  coordinatorName?: string;

  @IsString()
  @IsOptional()
  coordinatorEmail?: string;

  @IsString()
  @MaxLength(64)
  @IsOptional()
  branchId?: string;

  @IsString()
  @MaxLength(150)
  @IsOptional()
  branchName?: string;

  @IsString()
  @MaxLength(64)
  @IsOptional()
  alegraItemId?: string;

  @IsString()
  @MaxLength(64)
  @IsOptional()
  alegraWarehouseId?: string;

  @IsBoolean()
  @IsOptional()
  alegraSyncEnabled?: boolean;
}
