import {
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
} from "class-validator";

export class VerifyProfileMotorcycleDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(12)
  @Matches(/^[A-Za-z0-9\s-]+$/, {
    message: "La placa solo puede contener letras, números o guiones",
  })
  plate!: string;

  @IsString()
  @IsOptional()
  @MaxLength(30)
  @Matches(/^[A-Za-z0-9.\s-]*$/, {
    message: "El número de documento contiene caracteres no permitidos",
  })
  documentNumber?: string;

  @IsString()
  @IsOptional()
  @MaxLength(60)
  documentType?: string;
}
