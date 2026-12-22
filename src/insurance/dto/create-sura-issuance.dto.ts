import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsEmail,
  IsIn,
  IsMongoId,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  MinLength,
  ValidateNested,
} from "class-validator";
import { Type } from "class-transformer";

export class SuraAddressDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(256)
  detalleDireccion!: string;

  @IsString()
  @Matches(/^[A-Za-z0-9]{2,10}$/, {
    message: "El código de departamento debe tener formato SURA (ej. CO11).",
  })
  departamento!: string;

  @IsString()
  @Matches(/^\d{8}$/, {
    message: "La ciudad debe ser un código DANE válido de 8 dígitos.",
  })
  ciudad!: string;
}

export class SuraPartyBaseDto {
  @IsString()
  @Matches(/^[A-Za-z]{1,4}$/)
  tipoIdentificacion!: string;

  @IsString()
  @MinLength(3)
  @MaxLength(15)
  @Matches(/^[a-zA-Z0-9]+$/)
  numeroIdentificacion!: string;

  @IsString()
  @MinLength(7)
  @MaxLength(30)
  celular!: string;

  @IsEmail()
  @MaxLength(60)
  correoElectronico!: string;

  @ValidateNested()
  @Type(() => SuraAddressDto)
  direccion!: SuraAddressDto;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  primerNombre?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  segundoNombre?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  primerApellido?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  segundoApellido?: string;

  @IsOptional()
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2})?$/)
  fechaNacimiento?: string;

  @IsOptional()
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2})?$/)
  fechaExpedicionDocumento?: string;

  @IsOptional()
  @IsString()
  @Matches(/^[A-Za-z]{2,5}$/)
  codigoNacionalidad?: string;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  nombre?: string;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  nombreComercial?: string;

  @IsOptional()
  @IsString()
  @Matches(/^[A-Za-z]{2,5}$/)
  paisConstitucion?: string;
}

export class SuraPolicyHolderDto extends SuraPartyBaseDto {
  @IsBoolean()
  esTomadorPrincipal!: boolean;
}

export class SuraBeneficiaryDto extends SuraPartyBaseDto {
  @IsIn(["OnerosoFinanciero", "OnerosoLeasing", "Nomina"])
  tipoBeneficiario!: "OnerosoFinanciero" | "OnerosoLeasing" | "Nomina";

  @IsOptional()
  @IsString()
  @MaxLength(20)
  @Matches(/^[a-zA-Z0-9]*$/)
  numeroContrato?: string;
}

export class CreateSuraIssuanceDto {
  @IsMongoId()
  quoteId!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(50)
  @Matches(/^[A-Za-z0-9_-]+$/)
  numeroCotizacion!: string;

  @IsString()
  @Matches(/^[a-zA-Z0-9]{5,7}$/, {
    message: "La placa debe tener entre 5 y 7 caracteres alfanuméricos.",
  })
  plate!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(50)
  @Matches(/^[a-zA-Z0-9-]+$/, {
    message: "El número de chasis contiene caracteres inválidos.",
  })
  chassis!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(50)
  @Matches(/^[a-zA-Z0-9-]+$/, {
    message: "El número de motor contiene caracteres inválidos.",
  })
  engine!: string;

  @IsOptional()
  @IsBoolean()
  hasTrailer?: boolean;

  @IsOptional()
  @IsBoolean()
  transportsFuel?: boolean;

  @ValidateNested()
  @Type(() => SuraAddressDto)
  insuredAddress!: SuraAddressDto;

  @IsOptional()
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2})?$/)
  insuredDocumentExpeditionDate?: string;

  @IsOptional()
  @IsString()
  @Matches(/^[A-Za-z]{2,5}$/)
  insuredNationalityCode?: string;

  @IsOptional()
  @IsBoolean()
  holderSameAsInsured?: boolean;

  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(2)
  @ValidateNested({ each: true })
  @Type(() => SuraPolicyHolderDto)
  tomadores?: SuraPolicyHolderDto[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(1)
  @ValidateNested({ each: true })
  @Type(() => SuraPartyBaseDto)
  additionalInsureds?: SuraPartyBaseDto[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(2)
  @ValidateNested({ each: true })
  @Type(() => SuraBeneficiaryDto)
  beneficiarios?: SuraBeneficiaryDto[];

  @IsBoolean()
  consentAccepted!: boolean;
}
