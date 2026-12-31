import {
  IsEmail,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
} from "class-validator";
import { Transform, Type } from "class-transformer";

export const POSTAL_CODE_REGEX = /^\d{5,8}$/;
export const SAFE_CATALOG_CODE_REGEX = /^[A-Za-z0-9_-]{1,32}$/;
export const SAFE_SKYDROPX_ID_REGEX = /^[A-Za-z0-9_-]{4,120}$/;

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
