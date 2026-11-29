import {
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  MinLength,
} from "class-validator";

export class LookupPlateDto {
  @IsString()
  @IsNotEmpty()
  @MinLength(4)
  @MaxLength(12)
  @Matches(/^[A-Za-z0-9-]+$/, {
    message: "La placa solo puede contener letras, números y guiones",
  })
  plate!: string;

  @IsString()
  @IsOptional()
  @MaxLength(60)
  documentType?: string;

  @IsString()
  @IsOptional()
  @MaxLength(30)
  @Matches(/^[A-Za-z0-9.\s-]*$/, {
    message: "El número de documento contiene caracteres no permitidos",
  })
  documentNumber?: string;
}
