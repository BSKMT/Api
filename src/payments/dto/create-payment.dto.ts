import { IsString, IsIn, IsOptional, MaxLength } from "class-validator";

export class CreatePaymentDto {
  @IsString()
  @MaxLength(120)
  eventSlug!: string;

  @IsString()
  @IsIn([
    "member-solo",
    "member-companion",
    "non-member-solo",
    "non-member-companion",
    "course-member-virtual",
    "course-member-semipresencial",
    "course-member-presencial",
    "course-non-member",
    "arpha-tecnica",
    "arpha-emergencia",
    "arpha-juridica",
    "arpha-ruta",
    "shop",
  ])
  tier!: string;

  @IsString()
  @IsOptional()
  @MaxLength(120)
  productSlug?: string;

  @IsString()
  @IsOptional()
  @MaxLength(120)
  relatedReference?: string;
}
