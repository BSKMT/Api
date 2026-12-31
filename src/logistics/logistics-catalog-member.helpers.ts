import { BadRequestException, NotFoundException } from "@nestjs/common";
import {
  formatFallbackOrderShipmentView,
  formatMemberShipmentView,
} from "./logistics-views.helpers";
import { executeSyncShipmentTracking } from "./logistics-tracking.helpers";
import type { LogisticsDeps } from "./logistics-context.types";

export async function executeLookupPostalCode(
  deps: LogisticsDeps,
  postalCode: string,
): Promise<{
  postalCode: string;
  results: Array<{
    place: string;
    department: string;
    city: string;
    postalCode: string;
  }>;
}> {
  const clean = postalCode.replace(/\D/g, "");
  if (!/^\d{5,8}$/.test(clean)) {
    throw new BadRequestException(
      "Código postal inválido. En Colombia ingresa los 6 dígitos 4-72 (ej: 110431, 050001).",
    );
  }
  if (!deps.httpClient.isConfigured()) {
    return { postalCode: clean, results: [] };
  }
  const res = await deps.httpClient.lookupPostalCode(clean, "CO");
  if (!res.ok || !Array.isArray(res.data?.data)) {
    return { postalCode: clean, results: [] };
  }
  return {
    postalCode: clean,
    results: res.data.data.map((entry) => ({
      place: entry.display_name || entry.place || entry.area_level2 || clean,
      department: entry.area_level1 || "",
      city: entry.area_level2 || entry.place || "",
      postalCode: entry.postal_code || clean,
    })),
  };
}

export async function executeListCatalogPackagings(
  deps: LogisticsDeps,
  query?: string,
) {
  if (!deps.httpClient.isConfigured()) {
    return {
      items: [
        { code: "4G", name: "Caja de cartón" },
        { code: "4H2", name: "Caja de plástico rígido" },
        { code: "5H4", name: "Bolsa de película de plástico" },
      ],
      source: "fallback_defaults",
    };
  }
  const res = await deps.httpClient.listPackagings(query);
  return {
    items: res.ok && Array.isArray(res.data?.data) ? res.data.data : [],
    source: "skydropx",
  };
}

export async function executeListCatalogConsignmentNotes(
  deps: LogisticsDeps,
  query?: string,
) {
  if (!deps.httpClient.isConfigured()) {
    return {
      items: [
        { consignment_note: "53101800", description: "Abrigos y chaquetas" },
        { consignment_note: "53102516", description: "Gorras" },
        { consignment_note: "46181500", description: "Ropa de seguridad" },
      ],
      source: "fallback_defaults",
    };
  }
  const res = await deps.httpClient.listConsignmentNotes(query);
  return {
    items: res.ok && Array.isArray(res.data?.data) ? res.data.data : [],
    source: "skydropx",
  };
}

export async function executeListCarrierServices(deps: LogisticsDeps) {
  if (!deps.httpClient.isConfigured()) {
    return { items: [], configured: false };
  }
  const res = await deps.httpClient.listCarrierServices();
  return {
    items: res.ok && Array.isArray(res.data?.data) ? res.data.data : [],
    configured: true,
  };
}

export async function executeGetMemberShipments(
  deps: LogisticsDeps,
  userId: string,
) {
  const shipments = await deps.shipmentModel
    .find({ userId })
    .sort({ createdAt: -1 })
    .limit(100)
    .lean();
  return {
    shipments: shipments.map((s) => formatMemberShipmentView(s)),
  };
}

export async function executeGetMemberShipmentDetail(
  deps: LogisticsDeps,
  userId: string,
  reference: string,
) {
  const cleanRef = reference.trim();
  const shipment = await deps.shipmentModel
    .findOne({
      userId,
      $or: [
        { shipmentCode: cleanRef },
        { orderNumber: cleanRef },
        { trackingNumber: cleanRef },
      ],
    })
    .lean();

  if (!shipment) {
    // Fallback: check if the user owns a Shop Order that hasn't generated a Shipment yet
    const order = await deps.orderModel
      .findOne({ userId, orderNumber: cleanRef })
      .lean();
    if (!order) {
      throw new NotFoundException("Envío o pedido no encontrado.");
    }
    return { shipment: formatFallbackOrderShipmentView(order) };
  }

  return { shipment: formatMemberShipmentView(shipment) };
}

export async function executeRefreshMemberShipment(
  deps: LogisticsDeps,
  userId: string,
  reference: string,
) {
  const cleanRef = reference.trim();
  const shipment = await deps.shipmentModel.findOne({
    userId,
    $or: [{ shipmentCode: cleanRef }, { orderNumber: cleanRef }],
  });
  if (!shipment) {
    return executeGetMemberShipmentDetail(deps, userId, cleanRef);
  }
  await executeSyncShipmentTracking(deps, String(shipment._id));
  return executeGetMemberShipmentDetail(deps, userId, cleanRef);
}
