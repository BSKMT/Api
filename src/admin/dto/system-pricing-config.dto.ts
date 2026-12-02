import {
  IsNumber,
  IsInt,
  IsString,
  IsBoolean,
  IsOptional,
  IsArray,
  ArrayMaxSize,
  ValidateNested,
  Min,
  Max,
  MaxLength,
  IsDateString,
} from "class-validator";
import { Type } from "class-transformer";

export class MembershipPricingDto {
  @IsNumber()
  @Min(0)
  @Max(100_000_000)
  renewalAmount!: number;

  @IsNumber()
  @Min(0)
  @Max(100_000_000)
  newMemberAmount!: number;

  @IsNumber()
  @Min(0)
  @Max(100_000_000)
  installmentAmount!: number;

  @IsInt()
  @Min(1)
  @Max(60)
  installmentsTotal!: number;

  @IsInt()
  @Min(30)
  @Max(1825)
  durationDays!: number;
}

export class CampaignDto {
  @IsDateString()
  startDate!: string;

  @IsDateString()
  endDate!: string;

  @IsOptional()
  @IsDateString()
  renewalStartDate?: string;

  @IsOptional()
  @IsDateString()
  renewalEndDate?: string;

  @IsOptional()
  @IsDateString()
  newMemberStartDate?: string;

  @IsInt()
  @Min(1)
  @Max(100_000)
  lotMinCapacity!: number;

  @IsInt()
  @Min(1)
  @Max(100_000)
  lotMaxCapacity!: number;

  @IsNumber()
  @Min(0)
  @Max(50_000_000)
  earlyBirdBonusAmount!: number;

  @IsInt()
  @Min(0)
  @Max(365)
  earlyBirdDays!: number;

  @IsBoolean()
  isActive!: boolean;
}

export class ArphaPricingDto {
  @IsNumber()
  @Min(0)
  @Max(50_000_000)
  tecnica!: number;

  @IsNumber()
  @Min(0)
  @Max(50_000_000)
  ruta!: number;

  @IsNumber()
  @Min(0)
  @Max(50_000_000)
  emergencia!: number;

  @IsNumber()
  @Min(0)
  @Max(50_000_000)
  juridica!: number;
}

export class PerksAndRatesDto {
  @IsNumber()
  @Min(0)
  @Max(50_000_000)
  officialKitPrice!: number;

  @IsNumber()
  @Min(0)
  @Max(50_000_000)
  annualGalaTicketPrice!: number;

  @IsNumber()
  @Min(0)
  @Max(100)
  shopMemberDiscountPercent!: number;

  @IsNumber()
  @Min(0)
  @Max(100)
  courseVirtualDiscountPercent!: number;

  @IsNumber()
  @Min(0)
  @Max(100)
  coursePresencialDiscountPercent!: number;

  @IsNumber()
  @Min(0)
  @Max(100)
  courseSemipresencialDiscountPercent!: number;

  @IsNumber()
  @Min(0)
  @Max(100)
  eventRodadaDiscountPercent!: number;

  @IsNumber()
  @Min(0)
  @Max(100)
  eventMediumDiscountPercent!: number;

  @IsNumber()
  @Min(0)
  @Max(100)
  eventExpeditionDiscountPercent!: number;

  @ValidateNested()
  @Type(() => ArphaPricingDto)
  arphaPricing!: ArphaPricingDto;
}

export class ComparisonRowDto {
  @IsString()
  @MaxLength(300)
  service!: string;

  @IsString()
  @MaxLength(300)
  registeredUser!: string;

  @IsString()
  @MaxLength(300)
  legendRenewal!: string;

  @IsString()
  @MaxLength(300)
  legendNew!: string;
}

export class TierFeaturesDto {
  @IsArray()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  @MaxLength(300, { each: true })
  freeTierFeatures!: string[];

  @IsArray()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  @MaxLength(300, { each: true })
  legendTierFeatures!: string[];

  @IsArray()
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => ComparisonRowDto)
  comparisonTable!: ComparisonRowDto[];
}

export class UpdateSystemPricingConfigDto {
  @IsOptional()
  _id?: unknown;

  @IsOptional()
  createdAt?: unknown;

  @IsOptional()
  updatedAt?: unknown;

  @IsOptional()
  __v?: unknown;

  @IsInt()
  @Min(2025)
  @Max(2100)
  seasonYear!: number;

  @IsBoolean()
  @IsOptional()
  isCurrentSeason?: boolean;

  @ValidateNested()
  @Type(() => MembershipPricingDto)
  membership!: MembershipPricingDto;

  @ValidateNested()
  @Type(() => CampaignDto)
  campaign!: CampaignDto;

  @ValidateNested()
  @Type(() => PerksAndRatesDto)
  perksAndRates!: PerksAndRatesDto;

  @ValidateNested()
  @Type(() => TierFeaturesDto)
  features!: TierFeaturesDto;
}
