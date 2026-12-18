import { evaluatePicoYPlacaForCity } from "./pico-y-placa-colombia.helpers";

export type TripCheckSeverity = "ok" | "warning" | "blocker";

export interface TripCheckItem {
  id: string;
  title: string;
  severity: TripCheckSeverity;
  detail: string;
}

export interface TripCheckReport {
  ready: boolean;
  overallStatus: TripCheckSeverity;
  headline: string;
  motorcycleLabel: string;
  plate: string;
  departureDate: string;
  returnDate: string;
  destinationLabel: string | null;
  distanceKm: number | null;
  eventTitle: string | null;
  checks: TripCheckItem[];
  restrictedTripDates: Array<{ date: string; hours: string | null }>;
  physicalChecklist: string[];
}

function checkDocumentCoversReturnDate(
  id: string,
  title: string,
  expiry: Date | string | null | undefined,
  returnDate: Date,
): TripCheckItem {
  if (!expiry) {
    return {
      id,
      title,
      severity: "warning",
      detail: `No tienes fecha de ${title} registrada en tu Garaje. Verifica que esté vigente antes de salir.`,
    };
  }
  const exp = new Date(expiry);
  if (Number.isNaN(exp.getTime())) {
    return {
      id,
      title,
      severity: "warning",
      detail: `Fecha de ${title} inválida. Confirma su vigencia.`,
    };
  }
  const iso = exp.toISOString().slice(0, 10);
  if (exp.getTime() < returnDate.getTime()) {
    return {
      id,
      title,
      severity: "blocker",
      detail: `Tu ${title} vence el ${iso}, antes de finalizar tu viaje (${returnDate.toISOString().slice(0, 10)}).`,
    };
  }
  return {
    id,
    title,
    severity: "ok",
    detail: `Vigente durante todo el viaje (vence el ${iso}).`,
  };
}

export function evaluateTripReadiness(params: {
  moto: {
    brand: string;
    modelLine: string;
    plate: string;
    soatExpiryDate?: Date | string | null;
    rtmExpiryDate?: Date | string | null;
    licenseExpiryDate?: Date | string | null;
    finesCount?: number | null;
    finesTotalAmount?: number | null;
    finesLastCheckedAt?: Date | string | null;
    finesStatus?: string | null;
  };
  oilRemainingKm?: number | null;
  departureDate: Date;
  returnDate: Date;
  destinationDepartment?: string | null;
  destinationMunicipality?: string | null;
  distanceKm?: number | null;
  eventTitle?: string | null;
}): TripCheckReport {
  const { moto, departureDate, returnDate } = params;
  const checks: TripCheckItem[] = [
    checkDocumentCoversReturnDate(
      "soat",
      "SOAT",
      moto.soatExpiryDate,
      returnDate,
    ),
    checkDocumentCoversReturnDate(
      "rtm",
      "Revisión Técnico-Mecánica",
      moto.rtmExpiryDate,
      returnDate,
    ),
    checkDocumentCoversReturnDate(
      "license",
      "Licencia de Conducción",
      moto.licenseExpiryDate,
      returnDate,
    ),
  ];

  // SIMIT from MongoDB cache ($0 Verifik cost!)
  const hasSimit =
    Boolean(moto.finesLastCheckedAt) && moto.finesStatus !== "DESCONOCIDO";
  if (!hasSimit) {
    checks.push({
      id: "simit",
      title: "Multas SIMIT (caché)",
      severity: "warning",
      detail:
        "Aún no has consultado SIMIT en tu Garaje. No se generaron cobros automáticos.",
    });
  } else if ((moto.finesCount ?? 0) > 0) {
    const amount = (moto.finesTotalAmount ?? 0).toLocaleString("es-CO");
    checks.push({
      id: "simit",
      title: "Multas SIMIT",
      severity: "warning",
      detail: `Tienes ${moto.finesCount} comparendo(s) por $ ${amount} COP en tu última consulta.`,
    });
  } else {
    checks.push({
      id: "simit",
      title: "Multas SIMIT",
      severity: "ok",
      detail: "Sin multas registradas en tu última consulta oficial.",
    });
  }

  // Maintenance / Oil vs trip distance
  if (
    params.distanceKm &&
    params.distanceKm > 0 &&
    typeof params.oilRemainingKm === "number"
  ) {
    if (params.oilRemainingKm < params.distanceKm) {
      checks.push({
        id: "oil_interval",
        title: "Cambio de aceite vs. distancia",
        severity: "warning",
        detail: `Te quedan ~${params.oilRemainingKm} km de aceite y el viaje es de ${params.distanceKm} km. Conviene cambiarlo antes de salir.`,
      });
    } else {
      checks.push({
        id: "oil_interval",
        title: "Cambio de aceite vs. distancia",
        severity: "ok",
        detail: `Tu aceite soporta la ruta (~${params.oilRemainingKm} km disponibles para ${params.distanceKm} km).`,
      });
    }
  }

  // Pico y Placa across all trip dates in destination municipality
  const restrictedTripDates: Array<{ date: string; hours: string | null }> = [];
  const destCity = params.destinationMunicipality?.trim() || null;
  const destDept = params.destinationDepartment?.trim() || null;

  if (destCity) {
    const spanDays = Math.min(
      30,
      Math.max(
        1,
        Math.ceil(
          (returnDate.getTime() - departureDate.getTime()) / 86_400_000,
        ) + 1,
      ),
    );
    const pyp = evaluatePicoYPlacaForCity({
      plate: moto.plate,
      municipality: destCity,
      department: destDept,
      referenceDate: departureDate,
      daysAhead: spanDays,
    });

    for (const day of pyp.weekCalendar) {
      if (day.restricted) {
        restrictedTripDates.push({ date: day.date, hours: day.hours });
      }
    }

    if (!pyp.isVerifiedCity) {
      checks.push({
        id: "pico_y_placa",
        title: `Pico y Placa en ${destCity}`,
        severity: "warning",
        detail: pyp.detailMessage,
      });
    } else if (restrictedTripDates.length > 0) {
      const datesList = restrictedTripDates.map((d) => d.date).join(", ");
      checks.push({
        id: "pico_y_placa",
        title: `Pico y Placa en ${pyp.municipality}`,
        severity: "warning",
        detail: `Tu placa ${moto.plate} tiene restricción el ${datesList} (${restrictedTripDates[0]?.hours ?? "horario oficial"}).`,
      });
    } else {
      checks.push({
        id: "pico_y_placa",
        title: `Pico y Placa en ${pyp.municipality}`,
        severity: "ok",
        detail: pyp.appliesToMotorcycles
          ? `Sin restricción para tu placa ${moto.plate} durante las fechas del viaje.`
          : `Las motocicletas están exentas en ${pyp.municipality}.`,
      });
    }
  }

  const hasBlocker = checks.some((c) => c.severity === "blocker");
  const hasWarning = checks.some((c) => c.severity === "warning");
  let overallStatus: TripCheckSeverity = "ok";
  let headline = "¡Todo listo para rodar!";
  if (hasBlocker) {
    overallStatus = "blocker";
    headline = "Atención: revisa tus documentos antes de salir";
  } else if (hasWarning) {
    overallStatus = "warning";
    headline = "Casi listo: revisa las alertas recomendadas";
  }

  const destLabel = [destCity, destDept].filter(Boolean).join(", ") || null;

  return {
    ready: !hasBlocker,
    overallStatus,
    headline,
    motorcycleLabel: `${moto.brand} ${moto.modelLine}`.trim(),
    plate: moto.plate,
    departureDate: departureDate.toISOString().slice(0, 10),
    returnDate: returnDate.toISOString().slice(0, 10),
    destinationLabel: destLabel,
    distanceKm: params.distanceKm ?? null,
    eventTitle: params.eventTitle ?? null,
    checks,
    restrictedTripDates,
    physicalChecklist: [
      "Presión de llantas (en frío, ajustada si llevas parrillero o alforjas)",
      "Tensión y lubricación de cadena / kit de arrastre",
      "Nivel de aceite, líquido de frenos y desgaste de pastillas",
      "Luces (alta, baja, stop, direccionales) y pito",
      "Impermeable, guantes de repuesto, chaleco reflectivo y kit despinche",
      "SOAT, licencia y tarjeta de propiedad (físicos o PDF offline)",
    ],
  };
}
