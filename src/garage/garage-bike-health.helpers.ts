import type {
  BikeHealthPillar,
  BikeHealthSummary,
  NullableDateValue,
  OptionalDateValue,
} from "./garage-fuel.types";

function evaluateDatePillar(
  id: "soat" | "rtm" | "license",
  title: string,
  expiry: OptionalDateValue,
  actionKey: string,
  nowMs: number,
): BikeHealthPillar {
  if (!expiry) {
    return {
      id,
      title,
      status: "pending",
      subtitle: "Sin registrar — sincroniza con RUNT o edita manualmente",
      actionLabel: "Configurar",
      actionKey,
    };
  }
  const ms = new Date(expiry).getTime();
  if (Number.isNaN(ms)) {
    return {
      id,
      title,
      status: "pending",
      subtitle: "Fecha por confirmar",
      actionLabel: "Revisar",
      actionKey,
    };
  }
  const days = Math.ceil((ms - nowMs) / 86_400_000);
  const dateIso = new Date(ms).toISOString().slice(0, 10);
  if (days < 0) {
    return {
      id,
      title,
      status: "pending",
      subtitle: `Vencido el ${dateIso} (hace ${Math.abs(days)} días)`,
      actionLabel: "Actualizar",
      actionKey,
    };
  }
  if (days <= 30) {
    return {
      id,
      title,
      status: "warning",
      subtitle: `Vence en ${days} días (${dateIso})`,
      actionLabel: "Renovar",
      actionKey,
    };
  }
  return {
    id,
    title,
    status: "ok",
    subtitle: `Vigente · quedan ${days} días (${dateIso})`,
    actionLabel: "Ver",
    actionKey,
  };
}

export function computeSixPillarBikeHealth(params: {
  soatExpiryDate?: NullableDateValue;
  rtmExpiryDate?: NullableDateValue;
  licenseExpiryDate?: NullableDateValue;
  finesCount?: number | null;
  finesStatus?: string | null;
  finesLastCheckedAt?: NullableDateValue;
  currentOdometerKm?: number | null;
  oilLifePercent?: number;
  hasOilLog: boolean;
  nowMs?: number;
}): BikeHealthSummary {
  const nowMs = params.nowMs ?? Date.now();
  const pillars: BikeHealthPillar[] = [
    evaluateDatePillar(
      "soat",
      "SOAT Obligatorio",
      params.soatExpiryDate,
      "open_legal",
      nowMs,
    ),
    evaluateDatePillar(
      "rtm",
      "Revisión Técnico-Mecánica",
      params.rtmExpiryDate,
      "open_legal",
      nowMs,
    ),
    evaluateDatePillar(
      "license",
      "Licencia de Conducción",
      params.licenseExpiryDate,
      "open_legal",
      nowMs,
    ),
  ];

  // Pillar 4: SIMIT Fines
  const hasSimitCheck =
    Boolean(params.finesLastCheckedAt) && params.finesStatus !== "DESCONOCIDO";
  const finesCount = params.finesCount ?? 0;
  if (!hasSimitCheck) {
    pillars.push({
      id: "simit",
      title: "Multas SIMIT",
      status: "pending",
      subtitle: "Sin consulta registrada aún",
      actionLabel: "Ver SIMIT",
      actionKey: "open_legal",
    });
  } else if (finesCount > 0) {
    pillars.push({
      id: "simit",
      title: "Multas SIMIT",
      status: "warning",
      subtitle: `${finesCount} comparendo(s) pendiente(s) en última consulta`,
      actionLabel: "Revisar multas",
      actionKey: "open_legal",
    });
  } else {
    pillars.push({
      id: "simit",
      title: "Multas SIMIT",
      status: "ok",
      subtitle: "Sin multas en última consulta oficial",
      actionLabel: "Ver",
      actionKey: "open_legal",
    });
  }

  // Pillar 5: Oil / Maintenance
  if (!params.hasOilLog) {
    pillars.push({
      id: "oil",
      title: "Aceite y Mantenimiento",
      status: "pending",
      subtitle: "Registra tu último cambio de aceite para calcular el próximo",
      actionLabel: "Registrar cambio de aceite",
      actionKey: "add_maintenance",
    });
  } else if ((params.oilLifePercent ?? 100) <= 20) {
    pillars.push({
      id: "oil",
      title: "Aceite y Mantenimiento",
      status: "warning",
      subtitle: `Vida útil baja (${params.oilLifePercent ?? 0}%) — agenda tu taller`,
      actionLabel: "Registrar mantenimiento",
      actionKey: "add_maintenance",
    });
  } else {
    pillars.push({
      id: "oil",
      title: "Aceite y Mantenimiento",
      status: "ok",
      subtitle: `Aceite al ${params.oilLifePercent ?? 100}% de vida útil`,
      actionLabel: "Ver bitácora",
      actionKey: "add_maintenance",
    });
  }

  // Pillar 6: Odometer
  const odo = params.currentOdometerKm ?? 0;
  if (odo <= 0) {
    pillars.push({
      id: "odometer",
      title: "Kilometraje",
      status: "pending",
      subtitle: "Registra tu odómetro para calcular rendimiento y desgastes",
      actionLabel: "Registrar kilometraje",
      actionKey: "update_odometer",
    });
  } else {
    pillars.push({
      id: "odometer",
      title: "Kilometraje",
      status: "ok",
      subtitle: `${odo.toLocaleString("es-CO")} km registrados`,
      actionLabel: "Actualizar",
      actionKey: "update_odometer",
    });
  }

  const okCount = pillars.filter((p) => p.status === "ok").length;
  const firstPriority =
    pillars.find((p) => p.status === "pending") ??
    pillars.find((p) => p.status === "warning") ??
    null;

  let statusLabel = "al día";
  if (okCount <= 2) {
    statusLabel = "requiere atención";
  } else if (okCount < pillars.length) {
    statusLabel = "en progreso";
  }

  return {
    score: okCount,
    total: pillars.length,
    statusLabel,
    pillars,
    nextStep: firstPriority
      ? {
          pillarId: firstPriority.id,
          title: firstPriority.title,
          description: firstPriority.subtitle,
          actionLabel: firstPriority.actionLabel,
          actionKey: firstPriority.actionKey,
        }
      : null,
  };
}
