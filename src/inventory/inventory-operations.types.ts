import type { BranchDocument } from "./schemas/branch.schema";
import type {
  InventoryEntityType,
  InventoryMovementDocument,
  InventoryMovementType,
  InventoryReferenceType,
} from "./schemas/inventory-movement.schema";

export interface RecordMovementInput {
  entityType: InventoryEntityType;
  entitySlug: string;
  entityName: string;
  sku?: string | null;
  branchId?: string | null;
  branchCode?: string | null;
  branchName?: string | null;
  alegraItemId?: string | null;
  alegraWarehouseId?: string | null;
  movementType: InventoryMovementType;
  quantityDelta: number;
  previousStock: number;
  newStock: number;
  referenceType: InventoryReferenceType;
  referenceId: string;
  idempotencyKey?: string | null;
  alegraSynced?: boolean;
  alegraDocumentId?: string | null;
  notes?: string | null;
  actorId?: string | null;
  actorName?: string | null;
}

export interface StockAdjustmentResult {
  entityType: InventoryEntityType;
  entitySlug: string;
  previousStock: number;
  newStock: number;
  alegraSynced: boolean;
  alegraAdjustmentId: string | null;
  alegraError: string | null;
}

export interface StockTransferResult {
  productSlug: string;
  originBranchName: string;
  destinationBranchName: string;
  quantity: number;
  alegraSynced: boolean;
  alegraTransferId: string | null;
  alegraError: string | null;
}

export type EmitOperationAuditFn = (
  eventType: string,
  actorId: string,
  path: string,
  details: Record<string, unknown>,
) => void;

export type RecordMovementFn = (
  input: RecordMovementInput,
) => Promise<InventoryMovementDocument | null>;

export type ResolveTargetBranchFn = (
  branchId?: string | null,
) => Promise<BranchDocument | null>;

export type GetOnlineBranchIdsFn = () => Promise<Set<string>>;
