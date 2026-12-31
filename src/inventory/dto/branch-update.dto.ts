import {
  IsString,
  IsOptional,
  IsEnum,
  IsBoolean,
  IsObject,
  IsEmail,
  IsMongoId,
  MinLength,
  MaxLength,
  Matches,
  ValidateNested,
} from "class-validator";
import { Type } from "class-transformer";
import { BranchStatus, BranchType } from "../schemas/branch.schema";
import { ALEGRA_ID_REGEX, BranchCoordinatesDto } from "./branch-create.dto";

export class UpdateBranchDto {
  @IsString()
  @MinLength(2)
  @MaxLength(150)
  @IsOptional()
  name?: string;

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
  address?: string | null;

  @IsString()
  @MaxLength(120)
  @IsOptional()
  city?: string | null;

  @IsString()
  @MaxLength(120)
  @IsOptional()
  department?: string | null;

  @IsString()
  @Matches(/^\d{5,8}$/)
  @IsOptional()
  postalCode?: string | null;

  @IsString()
  @Matches(/^[A-Z]{2}$/)
  @IsOptional()
  countryCode?: string;

  @IsString()
  @MaxLength(30)
  @IsOptional()
  addressReference?: string | null;

  @IsString()
  @MaxLength(60)
  @IsOptional()
  contactName?: string | null;

  @IsString()
  @MaxLength(120)
  @IsOptional()
  skydropxAddressTemplateId?: string | null;

  @IsString()
  @MaxLength(40)
  @IsOptional()
  phone?: string | null;

  @IsEmail()
  @MaxLength(160)
  @IsOptional()
  email?: string | null;

  @IsString()
  @MaxLength(200)
  @IsOptional()
  schedule?: string | null;

  @IsObject()
  @ValidateNested()
  @Type(() => BranchCoordinatesDto)
  @IsOptional()
  coordinates?: BranchCoordinatesDto | null;

  @IsString()
  @MaxLength(64)
  @Matches(ALEGRA_ID_REGEX)
  @IsOptional()
  alegraWarehouseId?: string | null;

  @IsString()
  @MaxLength(64)
  @Matches(ALEGRA_ID_REGEX)
  @IsOptional()
  alegraSellerId?: string | null;

  @IsString()
  @MaxLength(64)
  @Matches(ALEGRA_ID_REGEX)
  @IsOptional()
  alegraBankAccountId?: string | null;

  @IsString()
  @MaxLength(64)
  @Matches(ALEGRA_ID_REGEX)
  @IsOptional()
  alegraNumberTemplateId?: string | null;

  @IsMongoId()
  @IsOptional()
  managerUserId?: string | null;

  @IsString()
  @MaxLength(150)
  @IsOptional()
  managerName?: string | null;
}
