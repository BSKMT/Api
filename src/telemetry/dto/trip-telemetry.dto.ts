import { Type } from "class-transformer";
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsEnum,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from "class-validator";
import { TripTransportMode } from "../schemas/rider-trip.schema";

export class SyncTripPointDto {
  @IsNumber()
  ts!: number;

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
  alt?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(450)
  spd?: number;

  @IsOptional()
  @IsNumber()
  @Min(-90)
  @Max(90)
  lean?: number;

  @IsOptional()
  @IsNumber()
  @Min(-90)
  @Max(90)
  pitch?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(20)
  g?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(360)
  brg?: number;
}

export class SyncTripSpeedBandsDto {
  @IsNumber()
  @Min(0)
  urbanSec!: number;

  @IsNumber()
  @Min(0)
  cruiseSec!: number;

  @IsNumber()
  @Min(0)
  highwaySec!: number;

  @IsNumber()
  @Min(0)
  fastSec!: number;
}

export class SyncTripDto {
  @IsString()
  @MinLength(3)
  @MaxLength(80)
  clientRideId!: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  motorcycleId?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  motorcycleLabel?: string | null;

  @IsOptional()
  @IsEnum(TripTransportMode)
  transportMode?: TripTransportMode;

  @IsString()
  @MinLength(1)
  @MaxLength(160)
  title!: string;

  @IsOptional()
  @IsString()
  @MaxLength(160)
  originLabel?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(160)
  destinationLabel?: string | null;

  @IsNumber()
  startTimeMillis!: number;

  @IsNumber()
  endTimeMillis!: number;

  @IsNumber()
  @Min(0)
  distanceMeters!: number;

  @IsNumber()
  @Min(0)
  durationSeconds!: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  movingDurationSeconds?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(450)
  maxSpeedKmh?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(450)
  avgSpeedKmh?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(90)
  maxLeanAngleDeg?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(90)
  maxLeanLeftDeg?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(90)
  maxLeanRightDeg?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(20)
  maxGForce?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  elevationGainMeters?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(100)
  smoothnessScore?: number;

  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => SyncTripSpeedBandsDto)
  speedBands?: SyncTripSpeedBandsDto;

  @IsOptional()
  @IsString()
  @MaxLength(12_000)
  encodedPolyline?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(1500)
  @ValidateNested({ each: true })
  @Type(() => SyncTripPointDto)
  pointsSample?: SyncTripPointDto[];

  @IsOptional()
  @IsBoolean()
  isAutoDetected?: boolean;

  @IsOptional()
  @IsBoolean()
  odometerSynced?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  posterUrl?: string | null;
}

export class BatchSyncTripsDto {
  @IsArray()
  @ArrayMaxSize(25)
  @ValidateNested({ each: true })
  @Type(() => SyncTripDto)
  trips!: SyncTripDto[];
}

export class UpdateTripDto {
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(160)
  title?: string;

  @IsOptional()
  @IsEnum(TripTransportMode)
  transportMode?: TripTransportMode;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  motorcycleId?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  motorcycleLabel?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(160)
  originLabel?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(160)
  destinationLabel?: string | null;
}
