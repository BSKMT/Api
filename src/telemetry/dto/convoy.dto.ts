import {
  IsBoolean,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  MinLength,
} from "class-validator";

export class CreateConvoyGroupDto {
  @IsString()
  @MinLength(2)
  @MaxLength(100)
  name!: string;

  @IsOptional()
  @IsString()
  @MaxLength(240)
  description?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  eventSlug?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  motorcycleName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  plate?: string | null;

  @IsOptional()
  @IsBoolean()
  isAnonymous?: boolean;
}

export class JoinConvoyGroupDto {
  @IsString()
  @MinLength(4)
  @MaxLength(24)
  code!: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  motorcycleName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  plate?: string | null;

  @IsOptional()
  @IsBoolean()
  isAnonymous?: boolean;
}

export class PinConvoyGroupDto {
  @IsBoolean()
  pinned!: boolean;
}

export class UpdateConvoyPositionDto {
  @IsNumber()
  @Min(-90)
  @Max(90)
  lat!: number;

  @IsNumber()
  @Min(-180)
  @Max(180)
  lng!: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(450)
  speedKmh?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(360)
  bearing?: number;

  @IsOptional()
  @IsNumber()
  @Min(-90)
  @Max(90)
  leanAngleDeg?: number;

  @IsOptional()
  @IsBoolean()
  isTalking?: boolean;

  @IsOptional()
  @IsBoolean()
  isAnonymous?: boolean;
}

export class ConvoySosDto {
  @IsNumber()
  @Min(-90)
  @Max(90)
  lat!: number;

  @IsNumber()
  @Min(-180)
  @Max(180)
  lng!: number;

  @IsOptional()
  @IsString()
  @MaxLength(240)
  message?: string;
}
