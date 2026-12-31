import type { GarageMotorcycle } from "./schemas/garage-motorcycle.schema";
import type {
  VerifikFinesRecord,
  VerifikFullDiagnosticRecord,
  VerifikSinisterRecord,
  VerifikTaxesRecord,
} from "../verifik/verifik.interfaces";
import type { VerifikCooldownDecision } from "./verifik-cooldown.helpers";

/**
 * Builds a $0-cost `VerifikFullDiagnosticRecord` directly from MongoDB persisted
 * motorcycle fields when `GET /garage/motorcycles/:id/diagnostic` hits the 30-day
 * Verifik cooldown (prevents bypassing the cooldown via the diagnostic endpoint).
 */
export function buildCachedFullDiagnosticFromMoto(
  moto: Pick<
    GarageMotorcycle,
    | "plate"
    | "brand"
    | "modelLine"
    | "year"
    | "displacementCc"
    | "color"
    | "vinOrEngineNumber"
    | "isRuntVerified"
    | "soatExpiryDate"
    | "insuranceCompany"
    | "policyNumber"
    | "runtSoatStatus"
    | "rtmExpiryDate"
    | "runtCdaName"
    | "runtRtmStatus"
    | "finesCount"
    | "finesTotalAmount"
    | "finesStatus"
    | "finesLastCheckedAt"
    | "finesDetails"
    | "taxesStatus"
    | "taxesPendingYears"
    | "fasecoldaCode"
    | "fasecoldaValue"
    | "sibgaValuation"
    | "valuationDetails"
    | "sinisterCount"
    | "sinisterStatus"
    | "sinisterDetails"
    | "picoYPlacaCity"
    | "fullDiagnosticLastSyncedAt"
  >,
  cooldown: VerifikCooldownDecision,
): VerifikFullDiagnosticRecord {
  const syncedAt =
    cooldown.lastSyncedAt ??
    (moto.fullDiagnosticLastSyncedAt
      ? new Date(moto.fullDiagnosticLastSyncedAt).toISOString()
      : new Date().toISOString());
  const finesStatus = (moto.finesStatus ??
    "DESCONOCIDO") as VerifikFinesRecord["status"];
  const taxesStatus = (moto.taxesStatus ??
    "DESCONOCIDO") as VerifikTaxesRecord["status"];
  const sinisterStatus = (moto.sinisterStatus ??
    "DESCONOCIDO") as VerifikSinisterRecord["status"];

  return {
    vehicle: {
      plate: moto.plate,
      brand: moto.brand,
      modelLine: moto.modelLine,
      year: moto.year,
      displacementCc: moto.displacementCc,
      color: moto.color,
      serviceType: null,
      classType: null,
      engineNumber: null,
      vinOrChassis: moto.vinOrEngineNumber ?? null,
      soat: moto.soatExpiryDate
        ? {
            expiryDate: new Date(moto.soatExpiryDate).toISOString(),
            startDate: null,
            insuranceCompany: moto.insuranceCompany ?? null,
            policyNumber: moto.policyNumber ?? null,
            status: moto.runtSoatStatus ?? null,
          }
        : null,
      rtm: moto.rtmExpiryDate
        ? {
            expiryDate: new Date(moto.rtmExpiryDate).toISOString(),
            certificateNumber: null,
            expeditionDate: null,
            cdaName: moto.runtCdaName ?? null,
            status: moto.runtRtmStatus ?? null,
          }
        : null,
      verifikId: null,
    },
    fines: {
      hasFines: (moto.finesCount ?? 0) > 0,
      totalFines: moto.finesCount ?? 0,
      totalAmount: moto.finesTotalAmount ?? 0,
      fines: (moto.finesDetails ??
        []) as unknown as VerifikFinesRecord["fines"],
      lastCheckedAt: moto.finesLastCheckedAt
        ? new Date(moto.finesLastCheckedAt).toISOString()
        : syncedAt,
      status: finesStatus,
    },
    taxes: {
      plate: moto.plate,
      pendingYears: moto.taxesPendingYears ?? [],
      totalAmount: 0,
      status: taxesStatus,
    },
    valuation: {
      plate: moto.plate,
      fasecoldaCode: moto.fasecoldaCode ?? null,
      fasecoldaValue: moto.fasecoldaValue ?? null,
      sibgaValuation: moto.sibgaValuation ?? null,
      currency: "COP",
      status:
        moto.fasecoldaValue || moto.sibgaValuation
          ? "VERIFICADO"
          : "DESCONOCIDO",
      details: moto.valuationDetails ?? null,
    },
    sinister: {
      plate: moto.plate,
      hasSinister: (moto.sinisterCount ?? 0) > 0,
      sinisterCount: moto.sinisterCount ?? 0,
      records: moto.sinisterDetails ?? [],
      status: sinisterStatus,
    },
    picoYPlaca: {
      plate: moto.plate,
      hasRestrictionToday: false,
      city: moto.picoYPlacaCity || "Bogotá",
      message: cooldown.message,
    },
    syncedAt,
    source: "VERIFIK_OFFICIAL",
    ownershipVerified: Boolean(moto.isRuntVerified),
    runtUnavailable: false,
    runtMessage: cooldown.message,
  };
}
