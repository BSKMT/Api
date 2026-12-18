import { evaluatePicoYPlacaForCity } from "./pico-y-placa-colombia.helpers";

export type TripCheckSeverity = "ok" | "warning" | "blocker";
type NullableDateValue = Date | string | null;
type OptionalDateValue = NullableDateValue | undefined;

interface TripCheckMotoInput {
  brand: string;
  modelLine: string;
  plate: string;
  soatExpiryDate?: NullableDateValue;
  rtmExpiryDate?: NullableDateValue;
  licenseExpiryDate?: NullableDateValue;
  finesCount?: number | null;
  finesTotalAmount?: number | null;
  finesLastCheckedAt?: NullableDateValue;
  finesStatus?: string | null;
}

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
  expiry: OptionalDateValue,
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

function evaluateSimitTripCheck(moto: TripCheckMotoInput): TripCheckItem {
  const hasSimit =
    Boolean(moto.finesLastCheckedAt) && moto.finesStatus !== "DESCONOCIDO";
  if (!hasSimit) {
    return {
      id: "simit",
      title: "Multas SIMIT (caché)",
      severity: "warning",
      detail:
        "Aún no has consultado SIMIT en tu Garaje. No se generaron cobros automáticos.",
    };
  }
  if ((moto.finesCount ?? 0) > 0) {
    const amount = (moto.finesTotalAmount ?? 0).toLocaleString("es-CO");
    return {
      id: "simit",
      title: "Multas SIMIT",
      severity: "warning",
      detail: `Tienes ${moto.finesCount} comparendo(s) por $ ${amount} COP en tu última consulta.`,
    };
  }
  return {
    id: "simit",
    title: "Multas SIMIT",
    severity: "ok",
    detail: "Sin multas registradas en tu última consulta oficial.",
  };
}

function evaluateOilTripCheck(
  oilRemainingKm: number | null | undefined,
  distanceKm: number | null | undefined,
): TripCheckItem | null {
  if (!distanceKm || distanceKm <= 0 || typeof oilRemainingKm !== "number") {
    return null;
  }
  if (oilRemainingKm < distanceKm) {
    return {
      id: "oil_interval",
      title: "Cambio de aceite vs. distancia",
      severity: "warning",
      detail: `Te quedan ~${oilRemainingKm} km de aceite y el viaje es de ${distanceKm} km. Conviene cambiarlo antes de salir.`,
    };
  }
  return {
    id: "oil_interval",
    title: "Cambio de aceite vs. distancia",
    severity: "ok",
    detail: `Tu aceite soporta la ruta (~${oilRemainingKm} km disponibles para ${distanceKm} km).`,
  };
}

function evaluateDestinationPicoYPlaca(
  plate: string,
  destCity: string,
  destDept: string | null,
  departureDate: Date,
  returnDate: Date,
): {
  check: TripCheckItem;
  restrictedDates: Array<{ date: string; hours: string | null }>;
} {
  const spanDays = Math.min(
    30,
    Math.max(
      1,
      Math.ceil((returnDate.getTime() - departureDate.getTime()) / 86_400_000) +
        1,
    ),
  );
  const pyp = evaluatePicoYPlacaForCity({
    plate,
    municipality: destCity,
    department: destDept,
    referenceDate: departureDate,
    daysAhead: spanDays,
  });

  const restrictedDates = pyp.weekCalendar
    .filter((day) => day.restricted)
    .map((day) => ({ date: day.date, hours: day.hours }));

  if (!pyp.isVerifiedCity) {
    return {
      restrictedDates,
      check: {
        id: "pico_y_placa",
        title: `Pico y Placa en ${destCity}`,
        severity: "warning",
        detail: pyp.detailMessage,
      },
    };
  }
  if (restrictedDates.length > 0) {
    const datesList = restrictedDates.map((d) => d.date).join(", ");
    return {
      restrictedDates,
      check: {
        id: "pico_y_placa",
        title: `Pico y Placa en ${pyp.municipality}`,
        severity: "warning",
        detail: `Tu placa ${plate} tiene restricción el ${datesList} (${restrictedDates[0]?.hours ?? "horario oficial"}).`,
      },
    };
  }
  return {
    restrictedDates,
    check: {
      id: "pico_y_placa",
      title: `Pico y Placa en ${pyp.municipality}`,
      severity: "ok",
      detail: pyp.appliesToMotorcycles
        ? `Sin restricción para tu placa ${plate} durante las fechas del viaje.`
        : `Las motocicletas están exentas en ${pyp.municipality}.`,
    },
  };
}

function resolveOverallTripStatus(checks: TripCheckItem[]): {
  ready: boolean;
  overallStatus: TripCheckSeverity;
  headline: string;
} {
  if (checks.some((c) => c.severity === "blocker")) {
    return {
      ready: false,
      overallStatus: "blocker",
      headline: "Atención: revisa tus documentos antes de salir",
    };
  }
  if (checks.some((c) => c.severity === "warning")) {
    return {
      ready: true,
      overallStatus: "warning",
      headline: "Casi listo: revisa las alertas recomendadas",
    };
  }
  return {
    ready: true,
    overallStatus: "ok",
    headline: "¡Todo listo para rodar!",
  };
}

function evaluateSimitTripCheck(moto: TripCheckMotoInput): TripCheckItem {
  const hasSimit =
    Boolean(moto.finesLastCheckedAt) && moto.finesStatus !== "DESCONOCIDO";
  if (!hasSimit) {
    return {
      id: "simit",
      title: "Multas SIMIT (caché)",
      severity: "warning",
      detail:
        "Aún no has consultado SIMIT en tu Garaje. No se generaron cobros automáticos.",
    };
  }
  if ((moto.finesCount ?? 0) > 0) {
    const amount = (moto.finesTotalAmount ?? 0).toLocaleString("es-CO");
    return {
      id: "simit",
      title: "Multas SIMIT",
      severity: "warning",
      detail: `Tienes ${moto.finesCount} comparendo(s) por $ ${amount} COP en tu última consulta.`,
    };
  }
  return {
    id: "simit",
    title: "Multas SIMIT",
    severity: "ok",
    detail: "Sin multas registradas en tu última consulta oficial.",
  };
}

function evaluateOilTripCheck(
  oilRemainingKm: number | null | undefined,
  distanceKm: number | null | undefined,
): TripCheckItem | null {
  if (!distanceKm || distanceKm <= 0 || typeof oilRemainingKm !== "number") {
    return null;
  }
  if (oilRemainingKm < distanceKm) {
    return {
      id: "oil_interval",
      title: "Cambio de aceite vs. distancia",
      severity: "warning",
      detail: `Te quedan ~${oilRemainingKm} km de aceite y el viaje es de ${distanceKm} km. Conviene cambiarlo antes de salir.`,
    };
  }
  return {
    id: "oil_interval",
    title: "Cambio de aceite vs. distancia",
    severity: "ok",
    detail: `Tu aceite soporta la ruta (~${oilRemainingKm} km disponibles para ${distanceKm} km).`,
  };
}

function evaluateDestinationPicoYPlaca(
  plate: string,
  destCity: string,
  destDept: string | null,
  departureDate: Date,
  returnDate: Date,
): {
  check: TripCheckItem;
  restrictedDates: Array<{ date: string; hours: string | null }>;
} {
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
    plate,
    municipality: destCity,
    department: destDept,
    referenceDate: departureDate,
    daysAhead: spanDays,
  });

  const restrictedDates = pyp.weekCalendar
    .filter((day) => day.restricted)
    .map((day) => ({ date: day.date, hours: day.hours }));

  if (!pyp.isVerifiedCity) {
    return {
      restrictedDates,
      check: {
        id: "pico_y_placa",
        title: `Pico y Placa en ${destCity}`,
        severity: "warning",
        detail: pyp.detailMessage,
      },
    };
  }
  if (restrictedDates.length > 0) {
    const datesList = restrictedDates.map((d) => d.date).join(", ");
    return {
      restrictedDates,
      check: {
        id: "pico_y_placa",
        title: `Pico y Placa en ${pyp.municipality}`,
        severity: "warning",
        detail: `Tu placa ${plate} tiene restricción el ${datesList} (${restrictedDates[0]?.hours ?? "horario oficial"}).`,
      },
    };
  }
  return {
    restrictedDates,
    check: {
      id: "pico_y_placa",
      title: `Pico y Placa en ${pyp.municipality}`,
      severity: "ok",
      detail: pyp.appliesToMotorcycles
        ? `Sin restricción para tu placa ${plate} durante las fechas del viaje.`
        : `Las motocicletas están exentas en ${pyp.municipality}.`,
    },
  };
}

function resolveOverallTripStatus(checks: TripCheckItem[]): {
  ready: boolean;
  overallStatus: TripCheckSeverity;
  headline: string;
} {
  if (checks.some((c) => c.severity === "blocker")) {
    return {
      ready: false,
      overallStatus: "blocker",
      headline: "Atención: revisa tus documentos antes de salir",
    };
  }
  if (checks.some((c) => c.severity === "warning")) {
    return {
      ready: true,
      overallStatus: "warning",
      headline: "Casi listo: revisa las alertas recomendadas",
    };
  }
  return {
    ready: true,
    overallStatus: "ok",
    headline: "¡Todo listo para rodar!",
  };
}

export function evaluateTripReadiness(params: {
  moto: TripCheckMotoInput;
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
    evaluateSimitTripCheck(moto),
  ];

  const oilCheck = evaluateOilTripCheck(
    params.oilRemainingKm,
    params.distanceKm,
  );
  if (oilCheck) checks.push(oilCheck);

  let restrictedTripDates: Array<{ date: string; hours: string | null }> = [];
  const destCity = params.destinationMunicipality?.trim() || null;
  const destDept = params.destinationDepartment?.trim() || null;

  if (destCity) {
    const pypResult = evaluateDestinationPicoYPlaca(
      moto.plate,
      destCity,
      destDept,
      departureDate,
      returnDate,
    );
    checks.push(pypResult.check);
    restrictedTripDates = pypResult.restrictedDates;
  }

  const summary = resolveOverallTripStatus(checks);
  const destLabel = [destCity, destDept].filter(Boolean).join(", ") || null;

  return {
    ready: summary.ready,
    overallStatus: summary.overallStatus,
    headline: summary.headline,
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
