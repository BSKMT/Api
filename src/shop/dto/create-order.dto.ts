import {
  ArrayMaxSize,
  ArrayMinSize,
  IsEmail,
  IsString,
  IsArray,
  IsEnum,
  IsMongoId,
  Matches,
  MinLength,
  ValidateNested,
  IsOptional,
  IsInt,
  Max,
  MaxLength,
  Min,
} from "class-validator";
import { Transform, Type } from "class-transformer";
import { OrderFulfillmentType } from "../schemas/order.schema";

export class OrderItemDto {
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

export class OrderShippingDestinationDto {
  @IsString()
  @MaxLength(60)
  @IsOptional()
  recipientName?: string;

  @IsString()
  @MaxLength(20)
  @IsOptional()
  phone?: string;

  @IsEmail()
  @MaxLength(160)
  @IsOptional()
  email?: string;

  @IsString()
  @MinLength(4)
  @MaxLength(120)
  street1!: string;

  @IsString()
  @MaxLength(20)
  @IsOptional()
  apartmentNumber?: string;

  @IsString()
  @MaxLength(80)
  @IsOptional()
  neighborhood?: string;

  @IsString()
  @MinLength(2)
  @MaxLength(80)
  city!: string;

  @IsString()
  @MinLength(2)
  @MaxLength(80)
  department!: string;

  @Transform(({ value }: { value: unknown }) =>
    typeof value === "string" ? value.replace(/\D/g, "").trim() : value,
  )
  @IsString()
  @Matches(/^\d{5,8}$/)
  postalCode!: string;

  @Transform(({ value }: { value: unknown }) =>
    typeof value === "string" ? value.toUpperCase().trim() : value,
  )
  @IsString()
  @Matches(/^[A-Z]{2}$/)
  @IsOptional()
  countryCode?: string;

  @IsString()
  @MaxLength(40)
  @IsOptional()
  reference?: string;
}

export class CreateOrderDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => OrderItemDto)
  items!: OrderItemDto[];

  @IsString()
  @IsOptional()
  @MaxLength(500)
  shippingAddress?: string;

  @ValidateNested()
  @Type(() => OrderShippingDestinationDto)
  @IsOptional()
  shippingDestination?: OrderShippingDestinationDto;

  @IsString()
  @Matches(/^[A-Za-z0-9_-]{4,120}$/)
  @IsOptional()
  shippingQuoteId?: string;

  @IsString()
  @Matches(/^[A-Za-z0-9_-]{4,120}$/)
  @IsOptional()
  shippingRateId?: string;

  @IsMongoId()
  @IsOptional()
  branchId?: string;

  @IsEnum(OrderFulfillmentType)
  @IsOptional()
  fulfillmentType?: OrderFulfillmentType;
}
