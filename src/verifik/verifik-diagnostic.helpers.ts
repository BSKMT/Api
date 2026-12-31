import type {
  VerifikSinisterRecord,
  VerifikTaxesRecord,
} from "./verifik.interfaces";
import { parseCopAmount, toSafeStr } from "./verifik-fines.helpers";

export {
  normalizeValuation,
  sanitizeSibgaCertificateUrl,
} from "./verifik-valuation.helpers";
export {
  toSafeStr,
  unwrapSimitPayload,
  normalizeFines,
} from "./verifik-fines.helpers";
export {
  normalizeDriverLicense,
  calculatePicoYPlaca,
} from "./verifik-driver-license.helpers";

function parseBogotaObligationVehicles(obj: Record<string, unknown>): {
  years: string[];
  total: number;
  recognized: boolean;
} {
  const obligation = obj.obligation;
  if (!obligation || typeof obligation !== "object") {
    return { years: [], total: 0, recognized: false };
  }
  const vehicles = (obligation as Record<string, unknown>).vehicle;
  if (!Array.isArray(vehicles)) {
    return { years: [], total: 0, recognized: true };
  }

  const years: string[] = [];
  let total = 0;
  for (const entry of vehicles) {
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as Record<string, unknown>;
    const obsStatus = toSafeStr(
      rec.obligationStatus ?? rec.status,
    ).toUpperCase();
    const amount = parseCopAmount(rec.totalToPay ?? rec.obligation);
    const isOverdue =
      obsStatus.includes("MOROS") ||
      obsStatus.includes("PENDIENT") ||
      obsStatus.includes("DEUD") ||
      amount > 0;
    if (isOverdue) {
      const yr = toSafeStr(rec.taxableYear ?? rec.year);
      if (yr && !years.includes(yr)) years.push(yr);
      total += amount;
    }
  }
  return { years, total, recognized: true };
}

function extractPendingTaxYears(obj: Record<string, unknown>): string[] {
  if (Array.isArray(obj.vigenciasPendientes)) {
    return obj.vigenciasPendientes.map((y) => toSafeStr(y)).filter(Boolean);
  }
  if (Array.isArray(obj.periodos)) {
    return obj.periodos.map((y) => toSafeStr(y)).filter(Boolean);
  }
  return [];
}

/**
 * Normalizes Bogotá vehicle tax responses (`/v2/co/bogota/vehicle/tax`).
 * NIST CSF 2.0 PR.DS-06: NEVER fabricates `AL_DIA` when upstream data is null/unavailable.
 */
export function normalizeTaxes(
  raw: unknown,
  plate: string,
): VerifikTaxesRecord {
  if (!raw || typeof raw !== "object") {
    return {
      plate,
      status: "DESCONOCIDO",
      pendingYears: [],
      totalAmount: 0,
      message:
        "No fue posible verificar el estado de impuestos distritales en este momento.",
    };
  }

  const obj = raw as Record<string, unknown>;
  const bogota = parseBogotaObligationVehicles(obj);
  const legacyPending = extractPendingTaxYears(obj);
  const pendientes = bogota.recognized ? bogota.years : legacyPending;

  const estado = toSafeStr(obj.estado ?? obj.status).toUpperCase();
  const totalAmount = bogota.recognized
    ? bogota.total
    : parseCopAmount(obj.totalPagar ?? obj.valorTotal ?? obj.total ?? 0);

  let status: VerifikTaxesRecord["status"] = "AL_DIA";
  if (
    pendientes.length > 0 ||
    totalAmount > 0 ||
    estado.includes("DEUDOR") ||
    estado.includes("MOROS") ||
    estado.includes("PENDIENTE")
  ) {
    status = "PENDIENTE";
  } else if (estado.includes("EXENTO")) {
    status = "EXENTO";
  }

  let message = "Vehículo a paz y salvo con sus obligaciones tributarias.";
  if (status === "PENDIENTE") {
    message = `Registra ${pendientes.length || 1} vigencia(s) pendientes de pago.`;
  } else if (status === "EXENTO") {
    message = "Vehículo exento de impuesto vehicular en Bogotá.";
  }

  return {
    plate,
    status,
    pendingYears: pendientes,
    totalAmount,
    lastPaymentDate: typeof obj.ultimoPago === "string" ? obj.ultimoPago : null,
    message,
  };
}

/**
 * Normalizes Fasecolda claims/sinisters (`/v2/co/fasecolda/sinister`).
 * Official response key is singular `sinister[]` with `accidentDate` and `protection`.
 * NIST CSF 2.0 PR.DS-06: NEVER fabricates `LIMPIO` when upstream data is null/unavailable.
 */
export function normalizeSinister(
  raw: unknown,
  plate: string,
): VerifikSinisterRecord {
  if (!raw || typeof raw !== "object") {
    return {
      plate,
      hasSinister: false,
      sinisterCount: 0,
      records: [],
      status: "DESCONOCIDO",
      message:
        "No fue posible consultar el historial de siniestros en Fasecolda en este momento.",
    };
  }

  const obj = raw as Record<string, unknown>;
  const list =
    obj.sinister ??
    obj.siniestros ??
    obj.sinisters ??
    obj.reclamaciones ??
    (Array.isArray(raw) ? raw : []);

  const records: VerifikSinisterRecord["records"] = [];
  if (Array.isArray(list)) {
    for (const item of list) {
      if (item && typeof item === "object") {
        const itemObj = item as Record<string, unknown>;
        const protection = toSafeStr(
          itemObj.protection ?? itemObj.tipo ?? itemObj.cobertura,
          "Siniestro reportado",
        );
        records.push({
          date: toSafeStr(
            itemObj.accidentDate ?? itemObj.fecha ?? itemObj.date,
          ),
          type: protection,
          severity: toSafeStr(
            itemObj.gravedad ?? itemObj.severidad ?? protection,
            "Reportado",
          ),
          amount: parseCopAmount(itemObj.monto ?? itemObj.valor ?? 0),
          description: toSafeStr(
            itemObj.descripcion ?? itemObj.concepto ?? protection,
          ),
        });
      }
    }
  }

  return {
    plate,
    hasSinister: records.length > 0,
    sinisterCount: records.length,
    records,
    status: records.length > 0 ? "CON_HISTORIAL" : "LIMPIO",
  };
}
