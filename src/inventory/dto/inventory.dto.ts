import {
  IsString,
  IsOptional,
  IsEnum,
  IsBoolean,
  IsNumber,
  IsInt,
  IsObject,
  IsEmail,
  IsMongoId,
  MinLength,
  MaxLength,
  Matches,
  Min,
  Max,
  ValidateNested,
} from "class-validator";
import { Type } from "class-transformer";
import { BranchStatus, BranchType } from "../schemas/branch.schema";
import { InventoryEntityType } from "../schemas/inventory-movement.schema";

const ALEGRA_ID_REGEX = /^[A-Za-z0-9_-]{1,64}$/;

export class BranchCoordinatesDto {
  @IsNumber()
  @Min(-90)
  @Max(90)
  lat!: number;

  @IsNumber()
  @Min(-180)
  @Max(180)
  lng!: number;
}

export class CreateBranchDto {
  @IsString()
  @MinLength(2)
  @MaxLength(32)
  @Matches(/^[A-Za-z0-9_-]+$/)
  code!: string;

  @IsString()
  @MinLength(2)
  @MaxLength(120)
  @Matches(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
  @IsOptional()
  slug?: string;

  @IsString()
  @MinLength(2)
  @MaxLength(150)
  name!: string;

  @IsEnum(BranchType)
  @IsOptional()
  type?: BranchType;

  @IsEnum(BranchStatus)
  @IsOptional()
  status?: BranchStatus;

  @IsBoolean()
  @IsOptional()
  isDefault?: boolean;

  @IsBoolean()
  @IsOptional()
  isOnlineFulfillmentEnabled?: boolean;

  @IsBoolean()
  @IsOptional()
  allowsPickup?: boolean;

  @IsBoolean()
  @IsOptional()
  allowsPosSales?: boolean;

  @IsString()
  @MaxLength(300)
  @IsOptional()
  address?: string;

  @IsString()
  @MaxLength(120)
  @IsOptional()
  city?: string;

  @IsString()
  @MaxLength(120)
  @IsOptional()
  department?: string;

  @IsString()
  @Matches(/^\d{5,8}$/)
  @IsOptional()
  postalCode?: string;

  @IsString()
  @Matches(/^[A-Z]{2}$/)
  @IsOptional()
  countryCode?: string;

  @IsString()
  @MaxLength(30)
  @IsOptional()
  addressReference?: string;

  @IsString()
  @MaxLength(60)
  @IsOptional()
  contactName?: string;

  @IsString()
  @MaxLength(120)
  @IsOptional()
  skydropxAddressTemplateId?: string;

  @IsString()
  @MaxLength(40)
  @IsOptional()
  phone?: string;

  @IsEmail()
  @MaxLength(160)
  @IsOptional()
  email?: string;

  @IsString()
  @MaxLength(200)
  @IsOptional()
  schedule?: string;

  @IsObject()
  @ValidateNested()
  @Type(() => BranchCoordinatesDto)
  @IsOptional()
  coordinates?: BranchCoordinatesDto | null;

  @IsString()
  @MaxLength(64)
  @Matches(ALEGRA_ID_REGEX)
  @IsOptional()
  alegraWarehouseId?: string;

  @IsBoolean()
  @IsOptional()
  createInAlegra?: boolean;

  @IsString()
  @MaxLength(64)
  @Matches(ALEGRA_ID_REGEX)
  @IsOptional()
  alegraSellerId?: string;

  @IsString()
  @MaxLength(64)
  @Matches(ALEGRA_ID_REGEX)
  @IsOptional()
  alegraBankAccountId?: string;

  @IsString()
  @MaxLength(64)
  @Matches(ALEGRA_ID_REGEX)
  @IsOptional()
  alegraNumberTemplateId?: string;

  @IsMongoId()
  @IsOptional()
  managerUserId?: string;

  @IsString()
  @MaxLength(150)
  @IsOptional()
  managerName?: string;
}

export class UpdateBranchDto {
  @IsString()
  @MinLength(2)
  @MaxLength(150)
  @IsOptional()
  name?: string;

  @IsEnum(BranchType)
  @IsOptional()
  type?: BranchType;

  @IsEnum(BranchStatus)
  @IsOptional()
  status?: BranchStatus;

  @IsBoolean()
  @IsOptional()
  isDefault?: boolean;

  @IsBoolean()
  @IsOptional()
  isOnlineFulfillmentEnabled?: boolean;

  @IsBoolean()
  @IsOptional()
  allowsPickup?: boolean;

  @IsBoolean()
  @IsOptional()
  allowsPosSales?: boolean;

  @IsString()
  @MaxLength(300)
  @IsOptional()
  address?: string | null;

  @IsString()
  @MaxLength(120)
  @IsOptional()
  city?: string | null;

  @IsString()
  @MaxLength(120)
  @IsOptional()
  department?: string | null;

  @IsString()
  @Matches(/^\d{5,8}$/)
  @IsOptional()
  postalCode?: string | null;

  @IsString()
  @Matches(/^[A-Z]{2}$/)
  @IsOptional()
  countryCode?: string;

  @IsString()
  @MaxLength(30)
  @IsOptional()
  addressReference?: string | null;

  @IsString()
  @MaxLength(60)
  @IsOptional()
  contactName?: string | null;

  @IsString()
  @MaxLength(120)
  @IsOptional()
  skydropxAddressTemplateId?: string | null;

  @IsString()
  @MaxLength(40)
  @IsOptional()
  phone?: string | null;

  @IsEmail()
  @MaxLength(160)
  @IsOptional()
  email?: string | null;

  @IsString()
  @MaxLength(200)
  @IsOptional()
  schedule?: string | null;

  @IsObject()
  @ValidateNested()
  @Type(() => BranchCoordinatesDto)
  @IsOptional()
  coordinates?: BranchCoordinatesDto | null;

  @IsString()
  @MaxLength(64)
  @Matches(ALEGRA_ID_REGEX)
  @IsOptional()
  alegraWarehouseId?: string | null;

  @IsString()
  @MaxLength(64)
  @Matches(ALEGRA_ID_REGEX)
  @IsOptional()
  alegraSellerId?: string | null;

  @IsString()
  @MaxLength(64)
  @Matches(ALEGRA_ID_REGEX)
  @IsOptional()
  alegraBankAccountId?: string | null;

  @IsString()
  @MaxLength(64)
  @Matches(ALEGRA_ID_REGEX)
  @IsOptional()
  alegraNumberTemplateId?: string | null;

  @IsMongoId()
  @IsOptional()
  managerUserId?: string | null;

  @IsString()
  @MaxLength(150)
  @IsOptional()
  managerName?: string | null;
}

export class AdjustStockDto {
  @IsEnum(InventoryEntityType)
  entityType!: InventoryEntityType;

  @IsString()
  @MinLength(2)
  @MaxLength(120)
  entitySlug!: string;

  @IsMongoId()
  @IsOptional()
  branchId?: string;

  @IsEnum(["in", "out"])
  type!: "in" | "out";

  @IsInt()
  @Min(1)
  @Max(100_000)
  @Type(() => Number)
  quantity!: number;

  @IsNumber()
  @Min(0)
  @Max(100_000_000)
  @IsOptional()
  @Type(() => Number)
  unitCost?: number;

  @IsString()
  @MinLength(2)
  @MaxLength(300)
  reason!: string;

  @IsBoolean()
  @IsOptional()
  syncToAlegra?: boolean;
}

export class TransferStockDto {
  @IsString()
  @MinLength(2)
  @MaxLength(120)
  productSlug!: string;

  @IsMongoId()
  originBranchId!: string;

  @IsMongoId()
  destinationBranchId!: string;

  @IsInt()
  @Min(1)
  @Max(100_000)
  @Type(() => Number)
  quantity!: number;

  @IsString()
  @MaxLength(300)
  @IsOptional()
  observations?: string;

  @IsBoolean()
  @IsOptional()
  syncToAlegra?: boolean;
}

export class LinkAlegraItemDto {
  @IsEnum(InventoryEntityType)
  entityType!: InventoryEntityType;

  @IsString()
  @MinLength(2)
  @MaxLength(120)
  entitySlug!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(64)
  @Matches(/^[A-Za-z0-9_-]{1,64}$/)
  alegraItemId!: string;

  @IsBoolean()
  @IsOptional()
  pullStockFromAlegra?: boolean;
}

export class UpdateInventorySyncConfigDto {
  @IsBoolean()
  @IsOptional()
  syncEnabled?: boolean;

  @IsBoolean()
  @IsOptional()
  autoSyncProductsToAlegra?: boolean;

  @IsBoolean()
  @IsOptional()
  autoSyncEventsToAlegra?: boolean;

  @IsBoolean()
  @IsOptional()
  autoSyncCoursesToAlegra?: boolean;

  @IsBoolean()
  @IsOptional()
  strictLiveCheckOnCheckout?: boolean;

  @IsBoolean()
  @IsOptional()
  strictFailClosedOnAlegraError?: boolean;

  @IsInt()
  @Min(0)
  @Max(1000)
  @IsOptional()
  @Type(() => Number)
  lowStockAlertThreshold?: number;

  @IsInt()
  @Min(5)
  @Max(120)
  @IsOptional()
  @Type(() => Number)
  pendingOrderHoldMinutes?: number;

  @IsInt()
  @Min(1)
  @Max(60)
  @IsOptional()
  @Type(() => Number)
  reconcileIntervalMinutes?: number;

  @IsMongoId()
  @IsOptional()
  defaultOnlineBranchId?: string | null;

  @IsString()
  @MaxLength(64)
  @Matches(ALEGRA_ID_REGEX)
  @IsOptional()
  defaultAlegraWarehouseId?: string | null;

  @IsBoolean()
  @IsOptional()
  posSalesPollingEnabled?: boolean;
}
