import {
  ArrayMaxSize,
  ArrayMinSize,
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
import { Type } from "class-transformer";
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

  @IsMongoId()
  @IsOptional()
  branchId?: string;

  @IsEnum(OrderFulfillmentType)
  @IsOptional()
  fulfillmentType?: OrderFulfillmentType;
}
