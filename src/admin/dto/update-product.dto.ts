import {
  IsString,
  IsOptional,
  IsEnum,
  IsNumber,
  IsInt,
  IsBoolean,
  IsUrl,
  Matches,
  MinLength,
  MaxLength,
  Min,
  Max,
} from "class-validator";
import { ProductStatus } from "../../shop/schemas/product.schema";

export class UpdateProductDto {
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
  name?: string;

  @IsString()
  @MaxLength(100)
  @IsOptional()
  collectionName?: string;

  @IsString()
  @MaxLength(100)
  @IsOptional()
  collection?: string;

  @IsString()
  @MaxLength(5000)
  @IsOptional()
  description?: string;

  @IsUrl({ protocols: ["https"], require_protocol: true })
  @MaxLength(500)
  @IsOptional()
  image?: string;

  @IsNumber()
  @Min(0)
  @Max(100_000_000)
  @IsOptional()
  publicPrice?: number;

  // A8: @Max(100) prevents negative checkout totals
  @IsNumber()
  @Min(0)
  @Max(100)
  @IsOptional()
  memberDiscountPercent?: number;

  @IsNumber()
  @Min(0)
  @Max(100_000)
  @IsInt()
  @IsOptional()
  stock?: number;

  @IsBoolean()
  @IsOptional()
  isNewProduct?: boolean;

  @IsBoolean()
  @IsOptional()
  isNew?: boolean;

  @IsBoolean()
  @IsOptional()
  featured?: boolean;

  @IsEnum(ProductStatus)
  @IsOptional()
  status?: ProductStatus;

  @IsString()
  @MaxLength(45)
  @IsOptional()
  sku?: string;

  @IsString()
  @MaxLength(64)
  @IsOptional()
  barcode?: string;

  @IsNumber()
  @Min(0)
  @Max(100_000_000)
  @IsOptional()
  unitCost?: number;

  @IsInt()
  @Min(0)
  @Max(10_000)
  @IsOptional()
  lowStockThreshold?: number;

  @IsBoolean()
  @IsOptional()
  trackInventory?: boolean;

  @IsString()
  @MaxLength(64)
  @Matches(/^[A-Za-z0-9_-]{1,64}$/)
  @IsOptional()
  alegraItemId?: string;

  @IsBoolean()
  @IsOptional()
  syncToAlegra?: boolean;

  @IsBoolean()
  @IsOptional()
  requiresShipping?: boolean;

  @IsNumber()
  @Min(0.05)
  @Max(200)
  @IsOptional()
  weightKg?: number;

  @IsNumber()
  @Min(1)
  @Max(250)
  @IsOptional()
  lengthCm?: number;

  @IsNumber()
  @Min(1)
  @Max(250)
  @IsOptional()
  widthCm?: number;

  @IsNumber()
  @Min(1)
  @Max(250)
  @IsOptional()
  heightCm?: number;

  @IsString()
  @MaxLength(32)
  @Matches(/^[A-Za-z0-9_-]{1,32}$/)
  @IsOptional()
  packageType?: string;

  @IsString()
  @MaxLength(32)
  @Matches(/^[A-Za-z0-9_-]{1,32}$/)
  @IsOptional()
  consignmentNote?: string;

  @IsBoolean()
  @IsOptional()
  freeShipping?: boolean;
}
