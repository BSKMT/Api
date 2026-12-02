import {
  ArrayMaxSize,
  IsArray,
  IsDateString,
  IsEnum,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from "class-validator";
import { MaintenanceType } from "../schemas/maintenance-log.schema";

export class CreateMaintenanceDto {
  @IsDateString()
  date!: string;

  @IsInt()
  @Min(0)
  @Max(2000000)
  odometerKm!: number;

  @IsEnum(MaintenanceType)
  maintenanceType!: MaintenanceType;

  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  workshop!: string;

  @IsArray()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  @MaxLength(100, { each: true })
  partsChanged!: string[];

  @IsOptional()
  @IsString()
  @MaxLength(80)
  oilType?: string;

  @IsNumber()
  @Min(0)
  @Max(100000000)
  cost!: number;

  @IsOptional()
  @IsString()
  @MaxLength(50)
  invoiceNumber?: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  notes?: string;
}
