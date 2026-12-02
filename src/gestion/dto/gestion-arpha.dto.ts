import {
  IsString,
  MinLength,
  MaxLength,
  Matches,
  IsIn,
  IsOptional,
  IsNumber,
  Min,
  Max,
  IsEnum,
} from "class-validator";
import { Transform } from "class-transformer";
import { ArphaRequestStatus } from "../../arpha/schemas/arpha-request.schema";

export class AssignArphaDto {
  @IsString()
  @Matches(/^[a-fA-F0-9]{24}$/, {
    message: "gestorId debe ser un ObjectId válido",
  })
  gestorId!: string;

  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  gestorName?: string;

  @IsIn(["campo", "mesa"])
  assignedType!: "campo" | "mesa";

  @IsOptional()
  @IsString()
  @MaxLength(64)
  eta?: string;
}

export class UpdateGestorLocationDto {
  @IsNumber()
  @Min(-90)
  @Max(90)
  lat!: number;

  @IsNumber()
  @Min(-180)
  @Max(180)
  lng!: number;
}

export class UpdateGestionStatusDto {
  @Transform(({ value }: { value: unknown }): ArphaRequestStatus => {
    if (typeof value !== "string") return value as ArphaRequestStatus;
    const v = value.toUpperCase().trim();
    if (v === "RESUELTO" || v === "RESOLVED")
      return ArphaRequestStatus.COMPLETED;
    if (v === "CANCELADO") return ArphaRequestStatus.CANCELLED;
    if (v === "EN_SITIO" || v === "ENSITIO") return ArphaRequestStatus.EN_SITIO;
    if (v === "EN_CAMINO" || v === "ENCAMINO")
      return ArphaRequestStatus.EN_CAMINO;
    return v as ArphaRequestStatus;
  })
  @IsEnum(ArphaRequestStatus)
  status!: ArphaRequestStatus;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  resolution?: string;
}
