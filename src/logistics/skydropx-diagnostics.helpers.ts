import type { Model } from "mongoose";
import type { BranchDocument } from "../inventory/schemas/branch.schema";
import type { SkydropxIntegrationConfigDocument } from "./schemas/skydropx-integration-config.schema";
import type { ShipmentDocument } from "./schemas/shipment.schema";
import type { SkydropxHttpClient } from "./skydropx-http.client";
import { ShipmentStatus } from "./skydropx.types";

export async function buildSkydropxDiagnosticsPayload(deps: {
  config: SkydropxIntegrationConfigDocument;
  shipmentModel: Model<ShipmentDocument>;
  branchModel: Model<BranchDocument>;
  httpClient: SkydropxHttpClient;
}): Promise<Record<string, unknown>> {
  const [
    totalShipments,
    inTransitCount,
    deliveredCount,
    exceptionCount,
    branches,
  ] = await Promise.all([
    deps.shipmentModel.countDocuments(),
    deps.shipmentModel.countDocuments({
      status: {
        $in: [
          ShipmentStatus.LABEL_READY,
          ShipmentStatus.PICKUP_SCHEDULED,
          ShipmentStatus.PICKED_UP,
          ShipmentStatus.IN_TRANSIT,
          ShipmentStatus.OUT_FOR_DELIVERY,
        ],
      },
    }),
    deps.shipmentModel.countDocuments({ status: ShipmentStatus.DELIVERED }),
    deps.shipmentModel.countDocuments({
      status: { $in: [ShipmentStatus.EXCEPTION, ShipmentStatus.ERROR] },
    }),
    deps.branchModel
      .find()
      .select(
        "code name address city department postalCode skydropxAddressTemplateId isDefault",
      )
      .lean(),
  ]);

  const creds = deps.httpClient.getCredentialStatus();
  let liveWallet: { balance: number; currency: string } | null = null;
  let activeCarriers: string[] = [];
  let upstreamConnected = false;
  let upstreamError: string | null = null;

  if (deps.httpClient.isConfigured()) {
    const [creditsRes, carriersRes] = await Promise.all([
      deps.httpClient.getCredits(),
      deps.httpClient.listCarrierServices(),
    ]);
    if (creditsRes.ok && creditsRes.data?.data) {
      upstreamConnected = true;
      liveWallet = {
        balance: Number(creditsRes.data.data.balance ?? 0),
        currency: creditsRes.data.data.currency ?? "COP",
      };
    } else if (!creditsRes.ok) {
      upstreamError = creditsRes.message;
    }

    if (carriersRes.ok && Array.isArray(carriersRes.data?.data)) {
      upstreamConnected = true;
      activeCarriers = Array.from(
        new Set(
          carriersRes.data.data
            .map((row) =>
              typeof row.carrier_name === "string" ? row.carrier_name : "",
            )
            .filter(Boolean),
        ),
      );
    }
  }

  return {
    envEnabled: creds.envEnabled,
    configEnabled: deps.config.enabled,
    ready:
      creds.envEnabled &&
      creds.hasClientId &&
      creds.hasClientSecret &&
      deps.config.enabled,
    hasClientId: creds.hasClientId,
    hasClientSecret: creds.hasClientSecret,
    hasWebhookSecret: creds.hasWebhookSecret,
    envMode: creds.envMode,
    configEnvironment: deps.config.environment,
    apiHost: creds.apiHost,
    upstreamConnected,
    upstreamError,
    liveWallet,
    activeCarriers,
    webhookEndpointUrl: "https://api.bskmt.com/api/logistics/skydropx/webhook",
    edgeWebhookEndpointUrl: "https://edge.bskmt.com/webhook/skydropx",
    branches: branches.map((b) => ({
      id: String(b._id),
      code: b.code,
      name: b.name,
      isDefault: Boolean(b.isDefault),
      postalCode: b.postalCode ?? null,
      city: b.city ?? null,
      department: b.department ?? null,
      hasOriginTemplate: Boolean(b.skydropxAddressTemplateId),
      skydropxAddressTemplateId: b.skydropxAddressTemplateId ?? null,
    })),
    stats: {
      totalShipments,
      inTransitCount,
      deliveredCount,
      exceptionCount,
    },
  };
}
