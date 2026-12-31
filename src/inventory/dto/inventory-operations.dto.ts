import {
  IsString,
  IsOptional,
  IsEnum,
  IsBoolean,
  IsNumber,
  IsInt,
  IsMongoId,
  MinLength,
  MaxLength,
  Matches,
  Min,
  Max,
} from "class-validator";
import { Type } from "class-transformer";
import { InventoryEntityType } from "../schemas/inventory-movement.schema";
import { ALEGRA_ID_REGEX } from "./branch-create.dto";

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
