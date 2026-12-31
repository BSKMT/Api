import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from "@nestjs/common";
import {
  isActiveLegendMember,
  isActiveMember,
} from "../common/utils/membership-access.util";
import {
  ProductStatus,
  type ProductDocument,
} from "../shop/schemas/product.schema";
import type { SkydropxConfigService } from "./skydropx-config.service";
import {
  computeCartQuoteFingerprint,
  computeParcelFromProducts,
} from "./logistics-parcel.helpers";
import { loadOrderProductPairs } from "./logistics-address.helpers";
import type { LogisticsDeps } from "./logistics-context.types";
import type { ShipmentParcelSnapshot } from "./skydropx.types";
import type { QuoteShippingDto } from "./dto/logistics.dto";

type OperationalConfig = Awaited<
  ReturnType<SkydropxConfigService["assertOperational"]>
>;

export interface ResolvedQuotationInput {
  branchId: string | null;
  parcel: ShipmentParcelSnapshot;
  freeShippingApplied: boolean;
  cartFingerprint: string | null;
  itemsSubtotal: number | null;
  isCustomParcel: boolean;
}

function assertBranchScopeForQuote(
  enforcedBranchId: string | null,
  requestedBranchId?: string | null,
): void {
  if (
    enforcedBranchId &&
    requestedBranchId &&
    requestedBranchId !== enforcedBranchId
  ) {
    throw new ForbiddenException(
      "Solo puedes cotizar envíos desde tu sucursal asignada.",
    );
  }
}

async function resolveParcelForOrderQuotation(
  deps: LogisticsDeps,
  actorUserId: string,
  dto: QuoteShippingDto,
  config: OperationalConfig,
  isStaffContext: boolean,
  enforcedBranchId: string | null,
): Promise<ResolvedQuotationInput> {
  const order = await deps.orderModel
    .findOne({ orderNumber: dto.orderNumber!.trim() })
    .lean();
  if (!order) {
    throw new NotFoundException("Pedido no encontrado para cotizar envío.");
  }
  if (!isStaffContext && order.userId !== actorUserId) {
    throw new ForbiddenException("No tienes permiso para cotizar este pedido.");
  }
  if (enforcedBranchId && order.branchId !== enforcedBranchId) {
    throw new ForbiddenException(
      "Solo puedes cotizar envíos para pedidos de tu sucursal asignada.",
    );
  }
  assertBranchScopeForQuote(enforcedBranchId, dto.branchId);

  const pairs = await loadOrderProductPairs(deps.productModel, order);
  const itemsSubtotal = order.itemsSubtotal ?? order.total;
  const computed = computeParcelFromProducts(pairs, config, itemsSubtotal);
  // Only staff may override parcel dimensions; non-staff must always use server-computed product weights.
  const parcel: ShipmentParcelSnapshot =
    isStaffContext && dto.parcel
      ? {
          weightKg: dto.parcel.weightKg,
          lengthCm: dto.parcel.lengthCm,
          widthCm: dto.parcel.widthCm,
          heightCm: dto.parcel.heightCm,
          declaredAmount:
            dto.parcel.declaredAmount ?? computed.parcel.declaredAmount,
          packageType: dto.parcel.packageType ?? computed.parcel.packageType,
          consignmentNote:
            dto.parcel.consignmentNote ?? computed.parcel.consignmentNote,
          packageContent:
            dto.parcel.packageContent ?? computed.parcel.packageContent,
          itemsCount: computed.parcel.itemsCount,
        }
      : computed.parcel;

  return {
    branchId: enforcedBranchId ?? dto.branchId ?? order.branchId ?? null,
    parcel,
    freeShippingApplied: false,
    cartFingerprint: null,
    itemsSubtotal: Math.round(itemsSubtotal),
    isCustomParcel: true,
  };
}

async function resolveParcelForCartQuotation(
  deps: LogisticsDeps,
  actorUserId: string,
  dto: QuoteShippingDto,
  config: OperationalConfig,
  isStaffContext: boolean,
  enforcedBranchId: string | null,
): Promise<ResolvedQuotationInput> {
  assertBranchScopeForQuote(enforcedBranchId, dto.branchId);
  const rawItems = dto.items ?? [];
  const aggregated = new Map<string, number>();
  for (const item of rawItems) {
    const slug = item.productSlug.trim();
    aggregated.set(slug, (aggregated.get(slug) ?? 0) + item.quantity);
  }
  const items = Array.from(aggregated.entries()).map(
    ([productSlug, quantity]) => ({ productSlug, quantity }),
  );
  const slugs = items.map((i) => i.productSlug);
  const products = await deps.productModel
    .find({ slug: { $in: slugs }, status: ProductStatus.PUBLISHED })
    .lean();
  const bySlug = new Map(products.map((p) => [p.slug, p]));

  const user =
    !isStaffContext && deps.usersService
      ? await deps.usersService.findById(actorUserId)
      : null;
  const isMember = isActiveMember(user);
  const isLegend = isActiveLegendMember(user);

  let itemsSubtotal = 0;
  const pairs: Array<{ product: ProductDocument; quantity: number }> = [];
  for (const item of items) {
    const product = bySlug.get(item.productSlug);
    if (!product) {
      throw new NotFoundException(
        `Producto no encontrado: ${item.productSlug}`,
      );
    }
    const rawPct = product.memberDiscountPercent ?? 15;
    const safePct = Number.isFinite(rawPct)
      ? Math.min(100, Math.max(0, rawPct))
      : 0;
    const discount = isMember ? safePct / 100 : 0;
    const unitPrice = Math.max(
      0,
      Math.round(product.publicPrice * (1 - discount)),
    );
    itemsSubtotal += unitPrice * item.quantity;
    pairs.push({ product, quantity: item.quantity });
  }

  const computed = computeParcelFromProducts(pairs, config, itemsSubtotal);
  const threshold = config.freeShippingThresholdCop;
  const freeShippingApplied =
    !isStaffContext &&
    (computed.allFreeShipping ||
      (config.legendFreeShipping && isLegend) ||
      (typeof threshold === "number" &&
        threshold > 0 &&
        itemsSubtotal >= threshold));

  return {
    branchId: enforcedBranchId ?? dto.branchId ?? null,
    parcel: computed.parcel,
    freeShippingApplied,
    cartFingerprint: computeCartQuoteFingerprint(items, itemsSubtotal),
    itemsSubtotal: Math.round(itemsSubtotal),
    isCustomParcel: false,
  };
}

export async function resolveQuotationInputs(
  deps: LogisticsDeps,
  actorUserId: string,
  dto: QuoteShippingDto,
  config: OperationalConfig,
  isStaffContext: boolean,
  enforcedBranchId: string | null = null,
): Promise<ResolvedQuotationInput> {
  if (dto.orderNumber) {
    return resolveParcelForOrderQuotation(
      deps,
      actorUserId,
      dto,
      config,
      isStaffContext,
      enforcedBranchId,
    );
  }
  if (dto.items && dto.items.length > 0) {
    return resolveParcelForCartQuotation(
      deps,
      actorUserId,
      dto,
      config,
      isStaffContext,
      enforcedBranchId,
    );
  }
  if (dto.parcel && isStaffContext) {
    assertBranchScopeForQuote(enforcedBranchId, dto.branchId);
    const def = config.defaultParcel;
    return {
      branchId: enforcedBranchId ?? dto.branchId ?? null,
      freeShippingApplied: false,
      cartFingerprint: null,
      itemsSubtotal: null,
      isCustomParcel: true,
      parcel: {
        weightKg: dto.parcel.weightKg,
        lengthCm: dto.parcel.lengthCm,
        widthCm: dto.parcel.widthCm,
        heightCm: dto.parcel.heightCm,
        declaredAmount: dto.parcel.declaredAmount ?? 100_000,
        packageType: dto.parcel.packageType || def.packageType || "4G",
        consignmentNote:
          dto.parcel.consignmentNote || def.consignmentNote || "53101800",
        packageContent: dto.parcel.packageContent || def.packageContent,
        itemsCount: 1,
      },
    };
  }
  throw new BadRequestException(
    "Debes enviar items del carrito, un número de pedido o dimensiones del paquete.",
  );
}
