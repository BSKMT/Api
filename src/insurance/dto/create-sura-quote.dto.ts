import {
  IsBoolean,
  IsIn,
  IsInt,
  IsMongoId,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
} from "class-validator";
import { Type } from "class-transformer";

export class CreateSuraQuoteDto {
  @IsOptional()
  @IsMongoId()
  motorcycleId?: string;

  @IsOptional()
  @IsIn(["individual", "convenio", "colectiva"])
  modality?: "individual" | "convenio" | "colectiva";

  @IsOptional()
  @IsString()
  @Matches(/^[a-zA-Z0-9]{5,7}$/, {
    message: "La placa debe tener entre 5 y 7 caracteres alfanuméricos.",
  })
  plate?: string;

  @IsOptional()
  @IsString()
  @Matches(/^\d{1,10}$/, {
    message: "El código Fasecolda debe contener solo dígitos (máx. 10).",
  })
  fasecoldaCode?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1950)
  @Max(2035)
  modelYear?: number;

  @IsString()
  @Matches(/^\d{8}$/, {
    message:
      "La ciudad de circulación debe ser un código DANE válido de 8 dígitos (ej. 11001000).",
  })
  circulationCityCode!: string;

  @IsOptional()
  @IsBoolean()
  isZeroKm?: boolean;

  @IsOptional()
  @IsBoolean()
  isArmored?: boolean;

  @IsOptional()
  @IsBoolean()
  hasThermoKing?: boolean;

  @IsOptional()
  @IsBoolean()
  hasVehicularGas?: boolean;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  @Max(500_000_000)
  accessoriesValue?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  @Max(500_000_000)
  specialAccessoriesValue?: number;

  @IsOptional()
  @IsString()
  @MaxLength(30)
  @Matches(/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2})?$/, {
    message:
      "La fecha de inicio de vigencia debe usar formato YYYY-MM-DD o YYYY-MM-DDTHH:mm:ss.",
  })
  policyStartDate?: string;
}
