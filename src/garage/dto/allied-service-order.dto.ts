import {
  ArrayMaxSize,
  IsArray,
  IsEnum,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
} from "class-validator";
import { MaintenanceType } from "../schemas/maintenance-log.schema";

const OBJECT_ID_REGEX = /^[a-fA-F0-9]{24}$/;

export class AlliedServiceOrderDto {
  @IsString()
  @IsNotEmpty()
  @Matches(OBJECT_ID_REGEX, {
    message: "motorcycleId debe ser un ObjectId válido",
  })
  motorcycleId!: string;

  @IsString()
  @IsNotEmpty()
  @Matches(OBJECT_ID_REGEX, {
    message: "targetUserId debe ser un ObjectId válido",
  })
  targetUserId!: string;

  @IsOptional()
  @IsString()
  @MaxLength(12)
  @Matches(/^[A-Z0-9\s-]+$/i, {
    message: "La placa solo debe contener letras, números o guión",
  })
  plate?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  alliedWorkshopName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(256)
  workshopAuthToken?: string;

  @IsInt()
  @Min(0)
  @Max(500000)
  odometerKm!: number;

  @IsEnum(MaintenanceType)
  maintenanceType!: MaintenanceType;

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
