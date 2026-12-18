import {
  IsBoolean,
  IsDateString,
  IsEnum,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from "class-validator";
import {
  FuelType,
  RiderLoadType,
  RidingCondition,
} from "../schemas/fuel-log.schema";

export class CreateFuelLogDto {
  @IsOptional()
  @IsDateString()
  date?: string;

  @IsInt()
  @Min(0)
  @Max(2000000)
  odometerKm!: number;

  @IsOptional()
  @IsEnum(FuelType)
  fuelType?: FuelType;

  @IsOptional()
  @IsNumber()
  @Min(0.05)
  @Max(40)
  gallons?: number;

  @IsOptional()
  @IsNumber()
  @Min(500)
  @Max(200000)
  pricePerGallonCop?: number;

  @IsOptional()
  @IsNumber()
  @Min(500)
  @Max(2000000)
  totalCostCop?: number;

  @IsOptional()
  @IsBoolean()
  isFullTank?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  stationBrand?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  stationName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  municipality?: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  department?: string;

  @IsOptional()
  @IsNumber()
  @Min(-90)
  @Max(90)
  lat?: number;

  @IsOptional()
  @IsNumber()
  @Min(-180)
  @Max(180)
  lng?: number;

  @IsOptional()
  @IsEnum(RidingCondition)
  ridingCondition?: RidingCondition;

  @IsOptional()
  @IsEnum(RiderLoadType)
  loadType?: RiderLoadType;

  @IsOptional()
  @IsBoolean()
  usedAdditive?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;
}

export class TripCheckDto {
  @IsDateString()
  departureDate!: string;

  @IsDateString()
  returnDate!: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  destinationDepartment?: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  destinationMunicipality?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(25000)
  distanceKm?: number;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  eventSlug?: string;
}
