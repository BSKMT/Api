import { Logger } from "@nestjs/common";
import type { AlegraInvoiceResponse } from "../alegra/alegra.interfaces";
import { ProductDocument } from "../shop/schemas/product.schema";
import { EventDocument } from "../events/schemas/event.schema";
import { CourseDocument } from "../events/schemas/course.schema";
import { BranchDocument } from "./schemas/branch.schema";
import {
  InventoryEntityType,
  InventoryMovementType,
  InventoryReferenceType,
} from "./schemas/inventory-movement.schema";
import type { RecordMovementInput } from "./inventory-operations.types";

interface PosCatalogMaps {
  branchesByWhId: Map<string, BranchDocument>;
  productsByAlegraId: Map<string, ProductDocument>;
  eventsByAlegraId: Map<string, EventDocument>;
  coursesByAlegraId: Map<string, CourseDocument>;
}

interface ResolvedPosEntity {
  entityType: InventoryEntityType;
  entitySlug: string;
  entityName: string;
  sku: string | null;
  currentStock: number;
}

function resolvePosEntityByAlegraId(
  itemId: string,
  lineReference: string | null | undefined,
  maps: PosCatalogMaps,
): ResolvedPosEntity | null {
  const product = maps.productsByAlegraId.get(itemId);
  if (product) {
    return {
      entityType: InventoryEntityType.PRODUCT,
      entitySlug: product.slug,
      entityName: product.name,
      sku: product.sku ?? lineReference ?? null,
      currentStock: product.stock,
    };
  }

  const event = maps.eventsByAlegraId.get(itemId);
  if (event) {
    const occupied = (event.registeredCount ?? 0) + (event.posSoldCount ?? 0);
    return {
      entityType: InventoryEntityType.EVENT,
      entitySlug: event.slug,
      entityName: event.title,
      sku: lineReference ?? null,
      currentStock: Math.max(0, (event.maxCapacity ?? 0) - occupied),
    };
  }

  const course = maps.coursesByAlegraId.get(itemId);
  if (course) {
    const occupied = (course.enrolledCount ?? 0) + (course.posSoldCount ?? 0);
    return {
      entityType: InventoryEntityType.COURSE,
      entitySlug: course.slug,
      entityName: course.title,
      sku: lineReference ?? null,
      currentStock: Math.max(0, (course.maxCapacity ?? 0) - occupied),
    };
  }

  return null;
}

interface PosInvoiceContext {
  invId: string;
  invNum: string;
  isVoid: boolean;
  whId: string | null;
  branchId: string | null;
  branchCode: string | null;
  branchName: string | null;
  actionLabel: "void" | "sale";
  actionNote: string;
  movementType: InventoryMovementType;
}

function buildPosMovementForLine(
  line: NonNullable<AlegraInvoiceResponse["items"]>[number],
  lineIndex: number,
  ctx: PosInvoiceContext,
  maps: PosCatalogMaps,
): { input: RecordMovementInput; logMessage: string } | null {
  const itemId = String(line.id);
  const rawQty = Number(line.quantity);
  const qty = Number.isFinite(rawQty)
    ? Math.min(1_000_000, Math.max(0, Math.floor(rawQty)))
    : 0;
  if (qty <= 0) return null;

  const entity = resolvePosEntityByAlegraId(itemId, line.reference, maps);
  if (!entity) return null;

  const quantityDelta = ctx.isVoid ? qty : -qty;
  const previousStock = ctx.isVoid
    ? Math.max(0, entity.currentStock - qty)
    : entity.currentStock + qty;

  return {
    input: {
      entityType: entity.entityType,
      entitySlug: entity.entitySlug,
      entityName: entity.entityName,
      sku: entity.sku,
      branchId: ctx.branchId,
      branchCode: ctx.branchCode,
      branchName: ctx.branchName,
      alegraItemId: itemId,
      alegraWarehouseId: ctx.whId,
      movementType: ctx.movementType,
      quantityDelta,
      previousStock,
      newStock: entity.currentStock,
      referenceType: InventoryReferenceType.ALEGRA_INVOICE,
      referenceId: ctx.invNum,
      idempotencyKey: `alegra-pos-${ctx.actionLabel}-${ctx.invId}-${itemId}-${lineIndex}`,
      alegraSynced: true,
      alegraDocumentId: ctx.invId,
      notes: `${ctx.actionNote} registrada en Alegra POS (${ctx.invNum})`,
    },
    logMessage: `Detected Alegra POS ${ctx.actionLabel}: invoice=${ctx.invNum} ${entity.entityType}=${entity.entitySlug} qty=${qty}`,
  };
}

function buildPosMovementsForInvoice(
  inv: AlegraInvoiceResponse,
  maps: PosCatalogMaps,
): Array<{
  input: RecordMovementInput;
  logMessage: string;
}> {
  const invId = String(inv.id);
  const isVoid = inv.status === "void";
  const whId = inv.warehouse?.id ? String(inv.warehouse.id) : null;
  const branch = whId ? maps.branchesByWhId.get(whId) : undefined;

  const ctx: PosInvoiceContext = {
    invId,
    invNum: inv.numberTemplate?.fullNumber ?? invId,
    isVoid,
    whId,
    branchId: branch ? String(branch._id) : null,
    branchCode: branch?.code ?? null,
    branchName: branch?.name ?? inv.warehouse?.name ?? null,
    actionLabel: isVoid ? "void" : "sale",
    actionNote: isVoid ? "Anulación" : "Venta",
    movementType: isVoid
      ? InventoryMovementType.POS_VOID
      : InventoryMovementType.POS_SALE,
  };

  return (inv.items ?? [])
    .map((line, idx) => buildPosMovementForLine(line, idx, ctx, maps))
    .filter(
      (entry): entry is { input: RecordMovementInput; logMessage: string } =>
        entry !== null,
    );
}

export async function logExternalPosInvoices(params: {
  invoices: AlegraInvoiceResponse[];
  hasKnownInvoice: (id: string) => Promise<boolean>;
  branchesByWhId: Map<string, BranchDocument>;
  productsByAlegraId: Map<string, ProductDocument>;
  eventsByAlegraId: Map<string, EventDocument>;
  coursesByAlegraId: Map<string, CourseDocument>;
  recordMovement: (input: RecordMovementInput) => Promise<unknown>;
  logger: Logger;
}): Promise<number> {
  const { invoices, hasKnownInvoice, recordMovement, logger } = params;
  const candidateInvoices = invoices.filter(
    (inv) => Boolean(inv?.id) && inv.status !== "draft",
  );

  const invoiceChecks = await Promise.all(
    candidateInvoices.map(async (inv) => ({
      inv,
      known: await hasKnownInvoice(String(inv.id)),
    })),
  );

  const maps: PosCatalogMaps = {
    branchesByWhId: params.branchesByWhId,
    productsByAlegraId: params.productsByAlegraId,
    eventsByAlegraId: params.eventsByAlegraId,
    coursesByAlegraId: params.coursesByAlegraId,
  };

  const pendingMovements = invoiceChecks
    .filter((entry) => !entry.known)
    .flatMap((entry) => buildPosMovementsForInvoice(entry.inv, maps));

  const results = await Promise.all(
    pendingMovements.map(async ({ input, logMessage }) => {
      const recorded = await recordMovement(input);
      if (recorded) {
        logger.log(logMessage);
        return 1;
      }
      return 0;
    }),
  );

  return results.reduce<number>((sum, n) => sum + n, 0);
}
