import {
  IsString,
  IsEmail,
  IsMongoId,
  IsOptional,
  MinLength,
  MaxLength,
  IsArray,
  ArrayMaxSize,
  IsIn,
} from "class-validator";
import { Transform } from "class-transformer";

export const VALID_ADMIN_MODULES = [
  "users",
  "courses",
  "events",
  "store",
  "inventory",
  "membership",
  "arpha",
  "eliminations",
  "config",
  "support",
  "insurance",
  "*",
] as const;

export class CreateAdministratorDto {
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

  @Transform(({ value }: { value: unknown }): unknown => {
    if (value === undefined || value === null) {
      return undefined;
    }
    if (Array.isArray(value)) {
      return value;
    }
    if (typeof value === "object") {
      return Object.entries(value)
        .filter(([_, v]) => Boolean(v))
        .map(([k]) => k);
    }
    // Fail-closed: preserve invalid types so @IsArray() rejects with HTTP 400.
    return value;
  })
  @IsArray()
  @ArrayMaxSize(20)
  @IsString({ each: true })
  @IsIn(VALID_ADMIN_MODULES, { each: true })
  @IsOptional()
  adminPermissions?: string[];

  @IsString()
  @MaxLength(64)
  @IsOptional()
  subrol?: string;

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
