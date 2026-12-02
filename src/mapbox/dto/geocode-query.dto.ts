import {
  IsNumber,
  IsString,
  MinLength,
  MaxLength,
  Min,
  Max,
} from "class-validator";
import { Type, Transform } from "class-transformer";

// MED-07: Restrict coordinates to Colombia bounding box (lat -4.5..13.6, lng -82..-66.5)
// to prevent Mapbox quota abuse with worldwide arbitrary geocoding/routing queries.
export const COLOMBIA_MIN_LAT = -4.5;
export const COLOMBIA_MAX_LAT = 13.6;
export const COLOMBIA_MIN_LNG = -82;
export const COLOMBIA_MAX_LNG = -66.5;

export class ReverseGeocodeQueryDto {
  @Type(() => Number)
  @IsNumber()
  @Min(COLOMBIA_MIN_LAT)
  @Max(COLOMBIA_MAX_LAT)
  lat!: number;

  @Type(() => Number)
  @IsNumber()
  @Min(COLOMBIA_MIN_LNG)
  @Max(COLOMBIA_MAX_LNG)
  lng!: number;
}

export class ForwardGeocodeQueryDto {
  @Transform(({ value }: { value: unknown }) =>
    typeof value === "string" ? value.trim() : value,
  )
  @IsString()
  @MinLength(2)
  @MaxLength(150)
  q!: string;
}

export class DirectionsQueryDto {
  @Type(() => Number)
  @IsNumber()
  @Min(COLOMBIA_MIN_LNG)
  @Max(COLOMBIA_MAX_LNG)
  originLng!: number;

  @Type(() => Number)
  @IsNumber()
  @Min(COLOMBIA_MIN_LAT)
  @Max(COLOMBIA_MAX_LAT)
  originLat!: number;

  @Type(() => Number)
  @IsNumber()
  @Min(COLOMBIA_MIN_LNG)
  @Max(COLOMBIA_MAX_LNG)
  destLng!: number;

  @Type(() => Number)
  @IsNumber()
  @Min(COLOMBIA_MIN_LAT)
  @Max(COLOMBIA_MAX_LAT)
  destLat!: number;
}
