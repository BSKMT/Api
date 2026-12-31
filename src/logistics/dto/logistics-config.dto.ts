import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsEmail,
  IsEnum,
  IsMongoId,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from "class-validator";
import { Transform, Type } from "class-transformer";
import type {
  SkydropxEnvironment,
  SkydropxPrintingFormat,
} from "../skydropx.types";
import { ParcelSpecDto, POSTAL_CODE_REGEX } from "./logistics-common.dto";

export class UpdateSkydropxDefaultOriginDto {
  @IsString()
  @MinLength(2)
  @MaxLength(60)
  name!: string;

  @IsString()
  @MinLength(2)
  @MaxLength(60)
  company!: string;

  @IsString()
  @MinLength(4)
  @MaxLength(120)
  street1!: string;

  @IsString()
  @MinLength(2)
  @MaxLength(80)
  areaLevel1!: string;

  @IsString()
  @MinLength(2)
  @MaxLength(80)
  areaLevel2!: string;

  @Transform(({ value }: { value: unknown }) =>
    typeof value === "string" ? value.replace(/\D/g, "").trim() : value,
  )
  @IsString()
  @Matches(POSTAL_CODE_REGEX)
  postalCode!: string;

  @IsString()
  @Matches(/^[A-Z]{2}$/)
  @IsOptional()
  countryCode?: string;

  @IsString()
  @MinLength(7)
  @MaxLength(20)
  phone!: string;

  @IsEmail()
  @MaxLength(160)
  email!: string;

  @IsString()
  @MinLength(2)
  @MaxLength(30)
  reference!: string;

  @IsString()
  @MaxLength(120)
  @IsOptional()
  skydropxAddressTemplateId?: string | null;
}

export class UpdateSkydropxConfigDto {
  @IsBoolean()
  @IsOptional()
  enabled?: boolean;

  @IsEnum(["sandbox", "production"])
  @IsOptional()
  environment?: SkydropxEnvironment;

  @IsBoolean()
  @IsOptional()
  autoQuoteAtCheckout?: boolean;

  @IsBoolean()
  @IsOptional()
  autoCreateOrderInSkydropx?: boolean;

  @IsBoolean()
  @IsOptional()
  autoGenerateLabelOnPaid?: boolean;

  @IsNumber()
  @Min(0)
  @Max(100_000_000)
  @IsOptional()
  @Type(() => Number)
  freeShippingThresholdCop?: number | null;

  @IsBoolean()
  @IsOptional()
  legendFreeShipping?: boolean;

  @IsNumber()
  @Min(0)
  @Max(500_000)
  @IsOptional()
  @Type(() => Number)
  handlingFeeCop?: number;

  @IsMongoId()
  @IsOptional()
  defaultOriginBranchId?: string | null;

  @ValidateNested()
  @Type(() => UpdateSkydropxDefaultOriginDto)
  @IsOptional()
  defaultOriginAddress?: UpdateSkydropxDefaultOriginDto;

  @ValidateNested()
  @Type(() => ParcelSpecDto)
  @IsOptional()
  defaultParcel?: ParcelSpecDto;

  @IsArray()
  @ArrayMaxSize(30)
  @IsString({ each: true })
  @IsOptional()
  allowedCarriers?: string[];

  @IsBoolean()
  @IsOptional()
  requirePickupOnly?: boolean;

  @IsEnum(["standard", "thermal"])
  @IsOptional()
  preferredPrintingFormat?: SkydropxPrintingFormat;

  @IsBoolean()
  @IsOptional()
  enableProtectionByDefault?: boolean;

  @IsBoolean()
  @IsOptional()
  notifyCustomerOnTrackingChange?: boolean;
}

export class SyncOriginTemplateDto {
  @IsMongoId()
  branchId!: string;

  @IsArray()
  @ArrayMaxSize(10)
  @IsString({ each: true })
  @IsOptional()
  verifyCarriers?: string[];
}
