import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from "class-validator";
import { Type } from "class-transformer";
import { SuraPolicyHolderDto } from "./create-sura-issuance.dto";

export class UpdateSuraProducerDto {
  @IsString()
  @MaxLength(10)
  @Matches(/^\d*$/, {
    message: "cdAsesor debe contener únicamente dígitos.",
  })
  cdAsesor!: string;

  @IsString()
  @MaxLength(10)
  @Matches(/^\d*$/, {
    message: "cdOficina debe contener únicamente dígitos.",
  })
  cdOficina!: string;

  @IsOptional()
  @IsString()
  @MaxLength(50)
  @Matches(/^[A-Za-z0-9]*$/)
  dni?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(50)
  @Matches(/^[A-Za-z]*$/)
  cdOrganizacion?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(50)
  @Matches(/^[A-Za-z]*$/)
  cdCanal?: string | null;
}

export class UpdateSuraConfigDto {
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  @IsOptional()
  @IsIn(["lab", "production"])
  environment?: "lab" | "production";

  @IsOptional()
  @IsIn(["individual", "convenio", "colectiva"])
  activeModality?: "individual" | "convenio" | "colectiva";

  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(3)
  @IsIn(["individual", "convenio", "colectiva"], { each: true })
  allowedModalities?: Array<"individual" | "convenio" | "colectiva">;

  @IsOptional()
  @ValidateNested()
  @Type(() => UpdateSuraProducerDto)
  producer?: UpdateSuraProducerDto;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  @Matches(/^(\d{12,40})?$/, {
    message: "La póliza de convenio debe tener entre 12 y 40 dígitos.",
  })
  agreementPolicyNumber?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  @Matches(/^(\d{12,40})?$/, {
    message: "La póliza master colectiva debe tener entre 12 y 40 dígitos.",
  })
  collectiveMasterPolicyNumber?: string | null;

  @IsOptional()
  @ValidateNested()
  @Type(() => SuraPolicyHolderDto)
  collectiveMasterHolder?: SuraPolicyHolderDto | null;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(60)
  quoteValidityDays?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(50)
  maxQuotesPerUserPerDay?: number;

  @IsOptional()
  @IsString()
  @MaxLength(25)
  @Matches(/^[+#0-9\s()-]+$/)
  suraAssistancePhone?: string;
}
