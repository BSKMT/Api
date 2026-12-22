import {
  IsMongoId,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  MinLength,
} from "class-validator";

export class AddSuraInternalNoteDto {
  @IsString()
  @IsNotEmpty()
  @MinLength(3)
  @MaxLength(1000)
  note!: string;
}

export class AssignSuraIssuanceDto {
  @IsOptional()
  @IsMongoId()
  gestorUserId?: string | null;
}

export class SearchSuraQuotationDto {
  @IsOptional()
  @IsString()
  @MaxLength(50)
  @Matches(/^[A-Za-z0-9_-]+$/)
  idCotizacion?: string;

  @IsOptional()
  @IsString()
  @MaxLength(50)
  @Matches(/^[A-Za-z0-9_-]+$/)
  idSolicitud?: string;

  @IsOptional()
  @IsString()
  @Matches(/^[a-zA-Z0-9]{5,7}$/)
  plate?: string;

  @IsOptional()
  @IsString()
  @Matches(/^[A-Za-z]{1,4}$/)
  documentType?: string;

  @IsOptional()
  @IsString()
  @MinLength(3)
  @MaxLength(15)
  @Matches(/^[a-zA-Z0-9]+$/)
  documentNumber?: string;
}
