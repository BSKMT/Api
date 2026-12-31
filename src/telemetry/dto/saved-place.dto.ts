import {
  IsEnum,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  MinLength,
} from "class-validator";
import { SavedPlaceCategory } from "../schemas/saved-place.schema";

export class UpsertSavedPlaceDto {
  @IsString()
  @MinLength(2)
  @MaxLength(80)
  clientId!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(120)
  name!: string;

  @IsOptional()
  @IsString()
  @MaxLength(240)
  address?: string;

  @IsOptional()
  @IsEnum(SavedPlaceCategory)
  category?: SavedPlaceCategory;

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
  @Min(1)
  visitCount?: number;

  @IsOptional()
  @IsString()
  @MaxLength(240)
  notes?: string | null;
}
