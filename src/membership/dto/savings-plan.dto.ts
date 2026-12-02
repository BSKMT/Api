import {
  IsBoolean,
  IsIn,
  IsMongoId,
  IsNotEmpty,
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
} from "class-validator";

export class RequestSavingsExtensionDto {
  @IsString()
  @IsNotEmpty()
  @MinLength(10, {
    message:
      "El motivo de la solicitud de prórroga debe tener al menos 10 caracteres.",
  })
  @MaxLength(1500)
  reason!: string;
}

export class RequestSavingsRefundDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  bankName!: string;

  @IsString()
  @IsIn(["ahorros", "corriente", "Ahorros", "Corriente"])
  accountType!: string;

  @IsString()
  @IsNotEmpty()
  @MinLength(6)
  @MaxLength(40)
  accountNumber!: string;

  @IsString()
  @IsNotEmpty()
  @MinLength(3)
  @MaxLength(120)
  accountHolderName!: string;

  @IsString()
  @IsIn(["CC", "CE", "NIT", "PASAPORTE"])
  identificationType!: string;

  @IsString()
  @IsNotEmpty()
  @MinLength(5)
  @MaxLength(32)
  identificationNumber!: string;
}

export class AppealSavingsRefundDto {
  @IsOptional()
  @IsMongoId()
  refundRequestId?: string;

  @IsString()
  @IsNotEmpty()
  @MinLength(15, {
    message: "La sustentación de apelación debe tener al menos 15 caracteres.",
  })
  @MaxLength(2000)
  explanation!: string;
}

export class EscalateSavingsLegalDto {
  @IsOptional()
  @IsMongoId()
  refundRequestId?: string;

  @IsString()
  @IsNotEmpty()
  @MinLength(20, {
    message:
      "El requerimiento formal ante el Comité Legal debe tener al menos 20 caracteres.",
  })
  @MaxLength(3000)
  statement!: string;
}

export class ReviewSavingsExtensionDto {
  @IsBoolean()
  approved!: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(1500)
  notes?: string;
}

export class ReviewSavingsRefundConsoleDto {
  @IsBoolean()
  approved!: boolean;

  @IsString()
  @IsNotEmpty()
  @MinLength(10, {
    message:
      "Las notas u observaciones del Director de Membresías deben tener al menos 10 caracteres.",
  })
  @MaxLength(2000)
  notes!: string;
}

export class ReviewSavingsRefundFinanceDto {
  @IsBoolean()
  approved!: boolean;

  @IsString()
  @IsNotEmpty()
  @MinLength(10, {
    message:
      "El concepto financiero de la Gerencia Financiera debe tener al menos 10 caracteres.",
  })
  @MaxLength(2000)
  notes!: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  radicadoDocument?: string;
}

export class ReviewSavingsLegalDto {
  @IsBoolean()
  approved!: boolean;

  @IsString()
  @IsNotEmpty()
  @MinLength(15, {
    message:
      "La resolución del Comité de Asuntos Legales debe contener debida motivación.",
  })
  @MaxLength(3000)
  notes!: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  committeeRadicado?: string;
}
