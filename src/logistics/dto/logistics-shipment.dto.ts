import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsEnum,
  IsInt,
  IsISO8601,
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
import { Type } from "class-transformer";
import {
  ShipmentSourceType,
  type SkydropxPrintingFormat,
} from "../skydropx.types";
import {
  ParcelSpecDto,
  QuoteDestinationDto,
  QuoteItemDto,
  SAFE_CATALOG_CODE_REGEX,
  SAFE_SKYDROPX_ID_REGEX,
  StructuredAddressDto,
} from "./logistics-common.dto";

export class QuoteShippingDto {
  @ValidateNested()
  @Type(() => QuoteDestinationDto)
  destination!: QuoteDestinationDto;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => QuoteItemDto)
  @IsOptional()
  items?: QuoteItemDto[];

  @ValidateNested()
  @Type(() => ParcelSpecDto)
  @IsOptional()
  parcel?: ParcelSpecDto;

  @IsMongoId()
  @IsOptional()
  branchId?: string;

  @IsString()
  @MaxLength(64)
  @IsOptional()
  orderNumber?: string;

  @IsBoolean()
  @IsOptional()
  packageProtected?: boolean;

  @IsArray()
  @ArrayMaxSize(15)
  @IsString({ each: true })
  @IsOptional()
  requestedCarriers?: string[];
}

export class PurchaseOrderLabelDto {
  @IsString()
  @Matches(SAFE_SKYDROPX_ID_REGEX)
  rateId!: string;

  @IsString()
  @Matches(SAFE_SKYDROPX_ID_REGEX)
  @IsOptional()
  quotationId?: string;

  @IsBoolean()
  confirmPurchase!: boolean;

  @ValidateNested()
  @Type(() => StructuredAddressDto)
  @IsOptional()
  destination?: StructuredAddressDto;

  @IsMongoId()
  @IsOptional()
  branchId?: string;

  @IsString()
  @Matches(SAFE_CATALOG_CODE_REGEX)
  @IsOptional()
  packageType?: string;

  @IsString()
  @Matches(SAFE_CATALOG_CODE_REGEX)
  @IsOptional()
  consignmentNote?: string;

  @IsString()
  @MaxLength(120)
  @IsOptional()
  packageContent?: string;

  @IsEnum(["standard", "thermal"])
  @IsOptional()
  printingFormat?: SkydropxPrintingFormat;

  @IsBoolean()
  @IsOptional()
  protected?: boolean;

  @IsNumber()
  @Min(0)
  @Max(100_000_000)
  @IsOptional()
  @Type(() => Number)
  declaredValue?: number;
}

export class CreateManualShipmentDto {
  @IsEnum(ShipmentSourceType)
  sourceType!: ShipmentSourceType;

  @IsString()
  @MaxLength(80)
  @IsOptional()
  relatedReference?: string;

  @IsMongoId()
  @IsOptional()
  recipientUserId?: string;

  @IsMongoId()
  @IsOptional()
  branchId?: string;

  @ValidateNested()
  @Type(() => StructuredAddressDto)
  destination!: StructuredAddressDto;

  @ValidateNested()
  @Type(() => ParcelSpecDto)
  parcel!: ParcelSpecDto;

  @IsString()
  @Matches(SAFE_SKYDROPX_ID_REGEX)
  @IsOptional()
  rateId?: string;

  @IsString()
  @Matches(SAFE_SKYDROPX_ID_REGEX)
  @IsOptional()
  quotationId?: string;

  @IsBoolean()
  @IsOptional()
  purchaseLabelNow?: boolean;

  @IsBoolean()
  @IsOptional()
  confirmPurchase?: boolean;

  @IsEnum(["standard", "thermal"])
  @IsOptional()
  printingFormat?: SkydropxPrintingFormat;

  @IsBoolean()
  @IsOptional()
  protected?: boolean;

  @IsNumber()
  @Min(0)
  @Max(100_000_000)
  @IsOptional()
  @Type(() => Number)
  declaredValue?: number;
}

export class SchedulePickupDto {
  @IsISO8601()
  scheduledFrom!: string;

  @IsISO8601()
  scheduledTo!: string;

  @IsInt()
  @Min(1)
  @Max(100)
  @IsOptional()
  @Type(() => Number)
  packages?: number;

  @IsNumber()
  @Min(0.1)
  @Max(500)
  @IsOptional()
  @Type(() => Number)
  totalWeight?: number;

  @IsBoolean()
  @IsOptional()
  includeManifest?: boolean;

  @IsBoolean()
  confirmSchedule!: boolean;
}

export class CancelShipmentDto {
  @IsString()
  @MinLength(4)
  @MaxLength(300)
  reason!: string;

  @IsBoolean()
  confirmCancel!: boolean;
}

export class AddShipmentNoteDto {
  @IsString()
  @MinLength(2)
  @MaxLength(1000)
  note!: string;
}
