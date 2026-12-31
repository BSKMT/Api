import { ForbiddenException, NotFoundException } from "@nestjs/common";
import { ensureString } from "../common/utils/sanitize-query.util";
import { parsePositiveInt } from "../common/utils/pagination.util";
import { findShipmentByIdOrCode } from "./logistics-address.helpers";
import { formatStaffShipmentView } from "./logistics-views.helpers";
import type { LogisticsDeps } from "./logistics-context.types";
import { ShipmentSourceType, ShipmentStatus } from "./skydropx.types";

export async function executeListStaffShipments(
  deps: LogisticsDeps,
  filters: {
    status?: unknown;
    sourceType?: unknown;
    branchId?: unknown;
    search?: unknown;
    page?: unknown;
    limit?: unknown;
  },
  enforcedBranchId: string | null,
) {
  const query: Record<string, unknown> = {};
  const statusStr = ensureString(filters.status)?.trim().toUpperCase();
  if (
    statusStr &&
    Object.values(ShipmentStatus).includes(statusStr as ShipmentStatus)
  ) {
    query.status = statusStr;
  }

  const sourceStr = ensureString(filters.sourceType)?.trim().toUpperCase();
  if (
    sourceStr &&
    Object.values(ShipmentSourceType).includes(sourceStr as ShipmentSourceType)
  ) {
    query.sourceType = sourceStr;
  }

  const branchStr = ensureString(filters.branchId)?.trim();
  if (enforcedBranchId) {
    if (branchStr && branchStr !== enforcedBranchId) {
      throw new ForbiddenException(
        "Solo puedes consultar envíos de tu sucursal asignada.",
      );
    }
    query.branchId = enforcedBranchId;
  } else if (branchStr) {
    query.branchId = branchStr;
  }

  const searchStr = ensureString(filters.search)?.trim();
  if (searchStr && /^[A-Za-z0-9._\-\s]{2,64}$/.test(searchStr)) {
    const escaped = searchStr.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
    const rx = new RegExp(escaped, "i");
    query.$or = [
      { shipmentCode: rx },
      { orderNumber: rx },
      { trackingNumber: rx },
      { carrierDisplayName: rx },
      { "recipientSummary.city": rx },
    ];
  }

  const page = parsePositiveInt(
    typeof filters.page === "string" || typeof filters.page === "number"
      ? filters.page
      : 1,
    1,
    1000,
  );
  const limit = parsePositiveInt(
    typeof filters.limit === "string" || typeof filters.limit === "number"
      ? filters.limit
      : 50,
    50,
    100,
  );
  const skip = (page - 1) * limit;

  const [items, total] = await Promise.all([
    deps.shipmentModel
      .find(query)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean(),
    deps.shipmentModel.countDocuments(query),
  ]);

  return {
    items: items.map((s) => formatStaffShipmentView(s, false)),
    total,
    page,
    limit,
    totalPages: Math.max(1, Math.ceil(total / limit)),
  };
}

export async function executeGetStaffShipmentDetail(
  deps: LogisticsDeps,
  shipmentIdOrCode: string,
  enforcedBranchId: string | null,
) {
  const shipment = await findShipmentByIdOrCode(
    deps.shipmentModel,
    shipmentIdOrCode,
  );
  if (!shipment) throw new NotFoundException("Envío no encontrado.");
  if (enforcedBranchId && shipment.branchId !== enforcedBranchId) {
    throw new ForbiddenException("Envío fuera de tu sucursal asignada.");
  }
  return formatStaffShipmentView(shipment, true);
}

export async function executeGetAdminMetrics(deps: LogisticsDeps) {
  const [
    total,
    pendingLabel,
    inTransit,
    outForDelivery,
    delivered,
    exceptions,
    cancelled,
    bySource,
  ] = await Promise.all([
    deps.shipmentModel.countDocuments(),
    deps.shipmentModel.countDocuments({
      status: {
        $in: [
          ShipmentStatus.QUOTE_PENDING,
          ShipmentStatus.ORDER_SYNCED,
          ShipmentStatus.LABEL_CREATING,
        ],
      },
    }),
    deps.shipmentModel.countDocuments({
      status: {
        $in: [
          ShipmentStatus.LABEL_READY,
          ShipmentStatus.PICKUP_SCHEDULED,
          ShipmentStatus.PICKED_UP,
          ShipmentStatus.IN_TRANSIT,
        ],
      },
    }),
    deps.shipmentModel.countDocuments({
      status: ShipmentStatus.OUT_FOR_DELIVERY,
    }),
    deps.shipmentModel.countDocuments({ status: ShipmentStatus.DELIVERED }),
    deps.shipmentModel.countDocuments({
      status: { $in: [ShipmentStatus.EXCEPTION, ShipmentStatus.ERROR] },
    }),
    deps.shipmentModel.countDocuments({
      status: { $in: [ShipmentStatus.CANCELLED, ShipmentStatus.RETURNED] },
    }),
    deps.shipmentModel.aggregate<{ _id: string; count: number }>([
      { $group: { _id: "$sourceType", count: { $sum: 1 } } },
    ]),
  ]);

  const status = await deps.skydropxConfig.getPublicStatus();
  let wallet: { balance: number; currency: string } | null = null;
  if (deps.httpClient.isConfigured()) {
    const creditsRes = await deps.httpClient.getCredits();
    if (creditsRes.ok && creditsRes.data?.data) {
      wallet = {
        balance: Number(creditsRes.data.data.balance ?? 0),
        currency: creditsRes.data.data.currency ?? "COP",
      };
    }
  }

  return {
    total,
    pendingLabel,
    inTransit,
    outForDelivery,
    delivered,
    exceptions,
    cancelled,
    bySource: Object.fromEntries(bySource.map((r) => [r._id, r.count])),
    skydropxAvailable: status.available,
    skydropxEnvironment: status.environment,
    wallet,
  };
}
