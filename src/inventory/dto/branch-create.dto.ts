import {
  IsString,
  IsOptional,
  IsEnum,
  IsBoolean,
  IsNumber,
  IsObject,
  IsEmail,
  IsMongoId,
  MinLength,
  MaxLength,
  Matches,
  Min,
  Max,
  ValidateNested,
} from "class-validator";
import { Type } from "class-transformer";
import { BranchStatus, BranchType } from "../schemas/branch.schema";

export const ALEGRA_ID_REGEX = /^[A-Za-z0-9_-]{1,64}$/;

export class BranchCoordinatesDto {
  @IsNumber()
  @Min(-90)
  @Max(90)
  lat!: number;

  @IsNumber()
  @Min(-180)
  @Max(180)
  lng!: number;
}

export class CreateBranchDto {
  @IsString()
  @MinLength(2)
  @MaxLength(32)
  @Matches(/^[A-Za-z0-9_-]+$/)
  code!: string;

  @IsString()
  @MinLength(2)
  @MaxLength(120)
  @Matches(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
  @IsOptional()
  slug?: string;

  @IsString()
  @MinLength(2)
  @MaxLength(150)
  name!: string;

  @IsEnum(BranchType)
  @IsOptional()
  type?: BranchType;

  @IsEnum(BranchStatus)
  @IsOptional()
  status?: BranchStatus;

  @IsBoolean()
  @IsOptional()
  isDefault?: boolean;

  @IsBoolean()
  @IsOptional()
  isOnlineFulfillmentEnabled?: boolean;

  @IsBoolean()
  @IsOptional()
  allowsPickup?: boolean;

  @IsBoolean()
  @IsOptional()
  allowsPosSales?: boolean;

  @IsString()
  @MaxLength(300)
  @IsOptional()
  address?: string;

  @IsString()
  @MaxLength(120)
  @IsOptional()
  city?: string;

  @IsString()
  @MaxLength(120)
  @IsOptional()
  department?: string;

  @IsString()
  @Matches(/^\d{5,8}$/)
  @IsOptional()
  postalCode?: string;

  @IsString()
  @Matches(/^[A-Z]{2}$/)
  @IsOptional()
  countryCode?: string;

  @IsString()
  @MaxLength(30)
  @IsOptional()
  addressReference?: string;

  @IsString()
  @MaxLength(60)
  @IsOptional()
  contactName?: string;

  @IsString()
  @MaxLength(120)
  @IsOptional()
  skydropxAddressTemplateId?: string;

  @IsString()
  @MaxLength(40)
  @IsOptional()
  phone?: string;

  @IsEmail()
  @MaxLength(160)
  @IsOptional()
  email?: string;

  @IsString()
  @MaxLength(200)
  @IsOptional()
  schedule?: string;

  @IsObject()
  @ValidateNested()
  @Type(() => BranchCoordinatesDto)
  @IsOptional()
  coordinates?: BranchCoordinatesDto | null;

  @IsString()
  @MaxLength(64)
  @Matches(ALEGRA_ID_REGEX)
  @IsOptional()
  alegraWarehouseId?: string;

  @IsBoolean()
  @IsOptional()
  createInAlegra?: boolean;

  @IsString()
  @MaxLength(64)
  @Matches(ALEGRA_ID_REGEX)
  @IsOptional()
  alegraSellerId?: string;

  @IsString()
  @MaxLength(64)
  @Matches(ALEGRA_ID_REGEX)
  @IsOptional()
  alegraBankAccountId?: string;

  @IsString()
  @MaxLength(64)
  @Matches(ALEGRA_ID_REGEX)
  @IsOptional()
  alegraNumberTemplateId?: string;

  @IsMongoId()
  @IsOptional()
  managerUserId?: string;

  @IsString()
  @MaxLength(150)
  @IsOptional()
  managerName?: string;
}
