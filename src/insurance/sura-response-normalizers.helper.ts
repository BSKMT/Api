import type {
  NormalizedCoverageItem,
  NormalizedSuraPlan,
  NormalizedSuraTariff,
  SuraIssuanceStatus,
  SuraQuotePlanNode,
  SuraRateCoverageGroupResponse,
  SuraRateResponse,
} from "./sura.types";

export function splitPipeMessages(raw?: string | null): string[] {
  if (!raw || typeof raw !== "string") return [];
  return raw
    .split("|")
    .map((m) => m.trim())
    .filter(Boolean);
}

function normalizeCoverages(
  groups?: SuraRateCoverageGroupResponse[],
): NormalizedCoverageItem[] {
  if (!Array.isArray(groups)) return [];
  const items: NormalizedCoverageItem[] = [];
  for (const grp of groups) {
    const groupCode = grp.cdGrupoCoberturasResultadoTarifa ?? "";
    for (const cov of grp.coberturasResultadoTarifa ?? []) {
      const coverageCode = cov.cdCoberturaResultadoTarifa ?? "";
      for (const opt of cov.gruposOpcionesResultadoTarifa ?? []) {
        items.push({
          groupCode,
          coverageCode,
          optionName:
            opt.dsGrupoOpcionesResultadoTarifa ??
            opt.cdGrupoOpcionesResultadoTarifa ??
            "",
          optionValueLabel: opt.dsOpcionTarifada ?? opt.cdOpcionTarifada ?? "",
          amount:
            typeof opt.valor === "number" && Number.isFinite(opt.valor)
              ? opt.valor
              : 0,
        });
      }
    }
  }
  return items;
}

function normalizeTariff(raw: SuraRateResponse): NormalizedSuraTariff | null {
  const idCotizacion = raw.idCotizacion?.trim();
  if (!idCotizacion) return null;
  return {
    idCotizacion,
    numeroCotizador: raw.numeroCotizador?.trim() || null,
    paymentCode: raw.formaDePago?.codiogoFormaPago?.trim() || null,
    paymentDescription:
      raw.formaDePago?.descripcion?.trim() || "Forma de pago SURA",
    isFinanced: Boolean(raw.formaDePago?.esFinanciada),
    isFractioned: Boolean(raw.formaDePago?.esFraccionada),
    installments:
      typeof raw.formaDePago?.numeroCuotas === "number"
        ? raw.formaDePago.numeroCuotas
        : null,
    annualPremium: Number(raw.primaAnual ?? 0),
    taxAmount: Number(raw.totalImpuesto ?? 0),
    taxRate: Number(raw.porImpuesto ?? 0),
    totalPremium: Number(raw.primaTotal ?? 0),
    fractionedPremium: Number(raw.primaFraccionada ?? raw.primaTotal ?? 0),
    coverages: normalizeCoverages(raw.coberturasTarifadas),
  };
}

function resolveInsuredValue(
  vehiculo?: SuraQuotePlanNode["vehiculo"],
): number | null {
  if (typeof vehiculo?.valorTotalAsegurado === "number") {
    return vehiculo.valorTotalAsegurado;
  }
  if (typeof vehiculo?.valorAsegurado === "number") {
    return vehiculo.valorAsegurado;
  }
  return null;
}

export function normalizeSuraQuoteNodes(
  rawNodes: SuraQuotePlanNode[],
): NormalizedSuraPlan[] {
  return rawNodes.map((node) => {
    const resultCode = (node.codigoResultado ?? "").trim();
    const tariffs = Array.isArray(node.tarifa)
      ? node.tarifa
          .map(normalizeTariff)
          .filter((t): t is NormalizedSuraTariff => t !== null)
      : [];
    const isSuccess =
      resultCode.toLowerCase() === "exitoso" && tariffs.length > 0;
    return {
      planCode: node.plan?.codigoPlan?.trim() || "UNKNOWN",
      planName: node.plan?.nombrePlan?.trim() || "Plan Movilidad SURA",
      salesPolicyCode: node.plan?.codigoPolizaVentas?.trim() || null,
      resultCode: resultCode || (isSuccess ? "Exitoso" : "ErrorDeNegocio"),
      isSuccess,
      messages: splitPipeMessages(node.mensaje),
      requestId: node.idSolicitud?.trim() || null,
      effectiveStart: node.feInicioVigencia?.trim() || null,
      effectiveEnd: node.feFinVigencia?.trim() || null,
      insuredValue: resolveInsuredValue(node.vehiculo),
      vehicleBrand: node.vehiculo?.dsMarca?.trim() || null,
      vehicleLine:
        node.vehiculo?.descripcionLineaCompleto?.trim() ||
        node.vehiculo?.dsLinea?.trim() ||
        null,
      vehicleClass: node.vehiculo?.dsClase?.trim() || null,
      inspectionValid:
        typeof node.vehiculo?.inspeccionValida === "boolean"
          ? node.vehiculo.inspeccionValida
          : null,
      tariffs,
    };
  });
}

export function mapSuraEstadoToInternalStatus(
  estado?: string | null,
  impedimentos?: string[],
): { status: SuraIssuanceStatus; isTerminal: boolean } {
  const norm = (estado ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim()
    .toLowerCase();

  if (
    norm.includes("expedid") ||
    norm.includes("emitid") ||
    norm.includes("vigente")
  ) {
    return { status: "issued", isTerminal: true };
  }
  if (
    norm.includes("rechaz") ||
    norm.includes("declin") ||
    norm.includes("anulad") ||
    norm.includes("cancel")
  ) {
    return { status: "rejected", isTerminal: true };
  }
  if (norm.includes("vencid") || norm.includes("expir")) {
    return { status: "expired", isTerminal: true };
  }
  if (impedimentos && impedimentos.length > 0) {
    return { status: "impediments", isTerminal: false };
  }
  if (
    norm.includes("evaluacion") ||
    norm.includes("proceso") ||
    norm.includes("pendiente")
  ) {
    return { status: "in_evaluation", isTerminal: false };
  }
  return { status: "in_evaluation", isTerminal: false };
}
