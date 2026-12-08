import {
  IsString,
  IsEmail,
  IsMongoId,
  IsOptional,
  MinLength,
  MaxLength,
  IsEnum,
} from "class-validator";
import { Transform } from "class-transformer";
import { UserSubrole } from "../../users/schemas/user-subdocuments.schema";

export class CreateCollaboratorDto {
  @IsString()
  @MaxLength(40)
  @IsOptional()
  cedula?: string;

  @IsString()
  @MaxLength(80)
  @IsOptional()
  primerNombre?: string;

  @IsString()
  @MaxLength(80)
  @IsOptional()
  segundoNombre?: string;

  @IsString()
  @MaxLength(80)
  @IsOptional()
  primerApellido?: string;

  @IsString()
  @MaxLength(80)
  @IsOptional()
  segundoApellido?: string;

  @IsEmail()
  @MaxLength(160)
  @IsOptional()
  correoInstitucional?: string;

  @IsString()
  @MaxLength(40)
  @IsOptional()
  telefono?: string;

  @IsString()
  @MaxLength(120)
  @IsOptional()
  cargo?: string;

  @IsString()
  @MaxLength(120)
  @IsOptional()
  area?: string;

  @Transform(
    ({ value, obj }: { value: unknown; obj?: Record<string, unknown> }) => {
      const raw = value ?? obj?.role;
      if (raw === undefined || raw === null || raw === "") {
        return UserSubrole.GESTOR_CAMPO;
      }
      if (typeof raw === "string") {
        // Fail-closed: preserve unrecognized strings so @IsEnum(UserSubrole) rejects with HTTP 400.
        return raw.trim();
      }
      return raw;
    },
  )
  @IsEnum(UserSubrole)
  @IsOptional()
  subrol?: UserSubrole;

  @IsMongoId()
  @IsOptional()
  assignedBranchId?: string;

  @IsString()
  @MaxLength(150)
  @IsOptional()
  assignedBranchName?: string;

  @IsString()
  @MaxLength(120)
  @IsOptional()
  tipoContrato?: string;

  @IsString()
  @MaxLength(100)
  @IsOptional()
  firstName?: string;

  @IsString()
  @MaxLength(100)
  @IsOptional()
  lastName?: string;

  @IsString()
  @MaxLength(20)
  @IsOptional()
  docType?: string;

  @IsString()
  @MaxLength(40)
  @IsOptional()
  docNumber?: string;

  @IsEmail()
  @MaxLength(160)
  @IsOptional()
  institutionalEmail?: string;

  @IsEmail()
  @MaxLength(160)
  @IsOptional()
  personalEmail?: string;

  @IsString()
  @MaxLength(40)
  @IsOptional()
  phone?: string;

  @IsString()
  @MaxLength(300)
  @IsOptional()
  address?: string;

  @IsString()
  @MaxLength(40)
  @IsOptional()
  birthDate?: string;

  @IsString()
  @MaxLength(10)
  @IsOptional()
  bloodType?: string;

  @IsString()
  @MaxLength(120)
  @IsOptional()
  emergencyContactName?: string;

  @IsString()
  @MaxLength(40)
  @IsOptional()
  emergencyContactPhone?: string;

  @IsString()
  @MaxLength(120)
  @IsOptional()
  position?: string;

  @IsString()
  @MaxLength(120)
  @IsOptional()
  department?: string;

  @IsString()
  @MaxLength(64)
  @IsOptional()
  role?: string;

  @IsString()
  @MinLength(12)
  @MaxLength(128)
  password!: string;
}
