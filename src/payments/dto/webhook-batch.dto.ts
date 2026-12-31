import {
  ArrayMaxSize,
  IsArray,
  IsNotEmpty,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  MaxLength,
  ValidateNested,
} from "class-validator";
import { Type } from "class-transformer";

export class WebhookBatchBodyDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(65_536)
  rawBody!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(256)
  signature!: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  source?: string;

  @IsOptional()
  @IsNumber()
  enqueuedAt?: number;
}

export class WebhookBatchItemDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(128)
  id!: string;

  @IsObject()
  @ValidateNested()
  @Type(() => WebhookBatchBodyDto)
  body!: WebhookBatchBodyDto;

  @IsOptional()
  timestamp?: number | string;
}

export class WebhookBatchPayloadDto {
  @IsArray()
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => WebhookBatchItemDto)
  batch!: WebhookBatchItemDto[];
}
