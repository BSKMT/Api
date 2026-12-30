import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsEmail,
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
import { Transform, Type } from "class-transformer";
import {
  ShipmentSourceType,
  type SkydropxEnvironment,
  type SkydropxPrintingFormat,
} from "../skydropx.types";

const POSTAL_CODE_REGEX = /^\d{5,8}$/;
const SAFE_CATALOG_CODE_REGEX = /^[A-Za-z0-9_-]{1,32}$/;
const SAFE_SKYDROPX_ID_REGEX = /^[A-Za-z0-9_-]{4,120}$/;

export class QuoteItemDto {
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  @Matches(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
  productSlug!: string;

  @IsInt()
  @Min(1)
  @Max(20)
  @Type(() => Number)
  quantity!: number;
}

export class StructuredAddressDto {
  @IsString()
  @MinLength(2)
  @MaxLength(60)
  name!: string;

  @IsString()
  @MaxLength(60)
  @IsOptional()
  company?: string;

  @IsString()
  @MinLength(4)
  @MaxLength(120)
  street1!: string;

  @IsString()
  @MaxLength(20)
  @IsOptional()
  apartmentNumber?: string;

  @IsString()
  @MinLength(2)
  @MaxLength(80)
  areaLevel1!: string;

  @IsString()
  @MinLength(2)
  @MaxLength(80)
  areaLevel2!: string;

  @IsString()
  @MaxLength(80)
  @IsOptional()
  areaLevel3?: string;

  @Transform(({ value }: { value: unknown }) =>
    typeof value === "string" ? value.replace(/\D/g, "").trim() : value,
  )
  @IsString()
  @Matches(POSTAL_CODE_REGEX, {
    message:
      "El código postal debe tener entre 5 y 8 dígitos (en Colombia usa 6 dígitos 4-72, ej: 110431)",
  })
  postalCode!: string;

  @Transform(({ value }: { value: unknown }) =>
    typeof value === "string" ? value.toUpperCase().trim() : value,
  )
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
  @MaxLength(40)
  reference!: string;
}

export class QuoteDestinationDto {
  @Transform(({ value }: { value: unknown }) =>
    typeof value === "string" ? value.replace(/\D/g, "").trim() : value,
  )
  @IsString()
  @Matches(POSTAL_CODE_REGEX, {
    message:
      "El código postal de destino debe contener 6 dígitos 4-72 (ej: 110111, 050001)",
  })
  postalCode!: string;

  @IsString()
  @MaxLength(80)
  @IsOptional()
  areaLevel1?: string;

  @IsString()
  @MaxLength(80)
  @IsOptional()
  areaLevel2?: string;

  @IsString()
  @MaxLength(80)
  @IsOptional()
  areaLevel3?: string;

  @Transform(({ value }: { value: unknown }) =>
    typeof value === "string" ? value.toUpperCase().trim() : value,
  )
  @IsString()
  @Matches(/^[A-Z]{2}$/)
  @IsOptional()
  countryCode?: string;
}

export class ParcelSpecDto {
  @IsNumber()
  @Min(0.1)
  @Max(200)
  @Type(() => Number)
  weightKg!: number;

  @IsNumber()
  @Min(1)
  @Max(250)
  @Type(() => Number)
  lengthCm!: number;

  @IsNumber()
  @Min(1)
  @Max(250)
  @Type(() => Number)
  widthCm!: number;

  @IsNumber()
  @Min(1)
  @Max(250)
  @Type(() => Number)
  heightCm!: number;

  @IsNumber()
  @Min(1000)
  @Max(100_000_000)
  @IsOptional()
  @Type(() => Number)
  declaredAmount?: number;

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
}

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
