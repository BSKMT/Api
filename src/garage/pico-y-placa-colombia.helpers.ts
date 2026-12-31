import {
  normalizeGeo,
  type CityPicoYPlacaRule,
  type MotoDigitRule,
  type PicoYPlacaDayStatus,
  type PicoYPlacaEvaluation,
} from "./pico-y-placa-colombia.types";
import {
  addDaysUtc,
  getColombiaHolidaysSet,
  toIsoDate,
} from "./pico-y-placa-colombia.holidays";
import { RESTRICTED_PICO_Y_PLACA_RULES } from "./pico-y-placa-restricted.catalog";
import {
  BOGOTA_EXEMPT_RULE,
  OTHER_EXEMPT_PICO_Y_PLACA_RULES,
} from "./pico-y-placa-exempt.catalog";

export type {
  MotoDigitRule,
  CityPicoYPlacaRule,
  PicoYPlacaDayStatus,
  PicoYPlacaEvaluation,
} from "./pico-y-placa-colombia.types";
export { getColombiaHolidaysSet } from "./pico-y-placa-colombia.holidays";

const DAY_SHORTS_ES = ["DO", "LU", "MA", "MI", "JU", "VI", "SÁ"];

export const COLOMBIA_PICO_Y_PLACA_CATALOG: CityPicoYPlacaRule[] = [
  BOGOTA_EXEMPT_RULE,
  ...RESTRICTED_PICO_Y_PLACA_RULES,
  ...OTHER_EXEMPT_PICO_Y_PLACA_RULES,
];

export function extractPlateNumericDigits(plate: string): {
  firstDigit: number | null;
  lastDigit: number | null;
} {
  const digits = (plate || "").replace(/\D/g, "");
  if (!digits) {
    return { firstDigit: null, lastDigit: null };
  }
  const first = Number(digits.slice(0, 1));
  const last = Number(digits.slice(-1));
  return {
    firstDigit: Number.isNaN(first) ? null : first,
    lastDigit: Number.isNaN(last) ? null : last,
  };
}

export function findCityPicoYPlacaRule(
  municipality?: string | null,
  department?: string | null,
): CityPicoYPlacaRule | null {
  const normCity = normalizeGeo(municipality ?? "");
  const normDept = normalizeGeo(department ?? "");
  if (!normCity) return null;

  // 1. Exact municipality + department match
  if (normDept) {
    const exactBoth = COLOMBIA_PICO_Y_PLACA_CATALOG.find(
      (r) =>
        normalizeGeo(r.department) === normDept &&
        (normalizeGeo(r.municipality) === normCity ||
          r.aliases.some((a) => normalizeGeo(a) === normCity)),
    );
    if (exactBoth) return exactBoth;
  }

  // 2. Exact municipality or alias match
  const exactCity = COLOMBIA_PICO_Y_PLACA_CATALOG.find(
    (r) =>
      normalizeGeo(r.municipality) === normCity ||
      r.aliases.some((a) => normalizeGeo(a) === normCity),
  );
  if (exactCity) return exactCity;

  // 3. Partial containment (e.g. "Bogotá D.C." or "Medellín, Antioquia")
  return (
    COLOMBIA_PICO_Y_PLACA_CATALOG.find(
      (r) =>
        normCity.includes(normalizeGeo(r.municipality)) ||
        r.aliases.some((a) => normCity.includes(normalizeGeo(a))),
    ) ?? null
  );
}

function getColombiaTodayUtc(baseDate = new Date()): Date {
  // Shift to Colombia UTC-5 calendar date
  const coMs = baseDate.getTime() - 5 * 3_600_000;
  const co = new Date(coMs);
  return new Date(
    Date.UTC(co.getUTCFullYear(), co.getUTCMonth(), co.getUTCDate()),
  );
}

function evaluateRuleOnDate(
  rule: CityPicoYPlacaRule | null,
  appliedDigit: number | null,
  dateUtc: Date,
  isToday: boolean,
): PicoYPlacaDayStatus {
  const iso = toIsoDate(dateUtc);
  const dow = dateUtc.getUTCDay(); // 0=Sun..6=Sat
  const holidays = getColombiaHolidaysSet(dateUtc.getUTCFullYear());
  const isHoliday = holidays.has(iso);

  const base: PicoYPlacaDayStatus = {
    date: iso,
    dayShort: DAY_SHORTS_ES[dow] ?? "",
    dayNumber: dateUtc.getUTCDate(),
    isToday,
    isHoliday,
    restricted: false,
    hours: null,
    reason: "Libre circulación",
  };

  if (!rule || !rule.appliesToMotorcycles || appliedDigit === null) {
    return base;
  }
  if (dow === 0 || dow === 6) {
    return { ...base, reason: "Fin de semana sin restricción general" };
  }
  if (rule.exemptHolidays && isHoliday) {
    return {
      ...base,
      reason: "Festivo nacional en Colombia — sin restricción",
    };
  }

  const restrictedDigits = rule.weekdayDigits[dow] ?? [];
  if (restrictedDigits.includes(appliedDigit)) {
    return {
      ...base,
      restricted: true,
      hours: rule.timeWindows,
      reason: `Restricción vigente (${rule.timeWindows ?? "horario oficial"})`,
    };
  }
  return base;
}

export function evaluatePicoYPlacaForCity(params: {
  plate: string;
  municipality?: string | null;
  department?: string | null;
  referenceDate?: Date;
  daysAhead?: number;
}): PicoYPlacaEvaluation {
  const cleanPlate = (params.plate || "")
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "");
  const { firstDigit, lastDigit } = extractPlateNumericDigits(cleanPlate);
  const rule = findCityPicoYPlacaRule(params.municipality, params.department);
  const todayUtc = getColombiaTodayUtc(params.referenceDate ?? new Date());
  const daysCount = Math.min(31, Math.max(7, params.daysAhead ?? 7));

  let appliedDigit: number | null = lastDigit;
  let appliedDigitLabel =
    lastDigit !== null
      ? `Último dígito numérico: ${lastDigit}`
      : "Placa sin dígitos";
  if (rule?.digitRule === "FIRST_DIGIT") {
    appliedDigit = firstDigit;
    appliedDigitLabel =
      firstDigit !== null
        ? `Primer dígito numérico: ${firstDigit}`
        : "Placa sin dígitos";
  } else if (rule && !rule.appliesToMotorcycles) {
    appliedDigit = null;
    appliedDigitLabel = "Motocicletas exentas";
  }

  const weekCalendar: PicoYPlacaDayStatus[] = [];
  for (let i = 0; i < daysCount; i++) {
    weekCalendar.push(
      evaluateRuleOnDate(rule, appliedDigit, addDaysUtc(todayUtc, i), i === 0),
    );
  }

  const todayStatus = weekCalendar[0];

  if (!rule) {
    const cityLabel = params.municipality?.trim() || "Ubicación consultada";
    const deptLabel = params.department?.trim() || "Colombia";
    return {
      plate: cleanPlate,
      firstDigit,
      lastDigit,
      appliedDigit: null,
      appliedDigitLabel: "Sin decreto registrado",
      department: deptLabel,
      municipality: cityLabel,
      isVerifiedCity: false,
      appliesToMotorcycles: false,
      hasRestrictionToday: false,
      restrictionHours: null,
      headline: "Sin restricción verificada en nuestro catálogo",
      detailMessage: `No tenemos decreto de Pico y Placa para motos registrado en ${cityLabel} (${deptLabel}). Confirma con la Secretaría de Tránsito local antes de rodar.`,
      zoneNote:
        "Consulta la fuente municipal oficial si vas a ingresar al perímetro urbano.",
      officialSourceUrl: null,
      validUntil: null,
      lastVerifiedAt: null,
      weekCalendar,
    };
  }

  let headline = "Hoy puedes rodar libre";
  let detailMessage = rule.zoneNote;
  if (!rule.appliesToMotorcycles) {
    headline = `Motos exentas en ${rule.municipality}`;
  } else if (todayStatus?.restricted) {
    headline = "Hoy tienes Pico y Placa";
    detailMessage = `${rule.timeWindows ?? "Horario oficial"} · ${appliedDigitLabel}. ${rule.zoneNote}`;
  } else if (todayStatus?.isHoliday) {
    headline = "Festivo en Colombia — Ruedas libre";
  }

  return {
    plate: cleanPlate,
    firstDigit,
    lastDigit,
    appliedDigit,
    appliedDigitLabel,
    department: rule.department,
    municipality: rule.municipality,
    isVerifiedCity: true,
    appliesToMotorcycles: rule.appliesToMotorcycles,
    hasRestrictionToday: Boolean(todayStatus?.restricted),
    restrictionHours: todayStatus?.restricted ? rule.timeWindows : null,
    headline,
    detailMessage: rule.specialRuleNote
      ? `${detailMessage} ${rule.specialRuleNote}`
      : detailMessage,
    zoneNote: rule.zoneNote,
    officialSourceUrl: rule.officialSourceUrl,
    validUntil: rule.validUntil,
    lastVerifiedAt: rule.lastVerifiedAt,
    weekCalendar,
  };
}

export function listPicoYPlacaDepartments(): Array<{
  department: string;
  municipalities: Array<{
    municipality: string;
    appliesToMotorcycles: boolean;
    digitRule: MotoDigitRule;
    timeWindows: string | null;
  }>;
}> {
  const byDept = new Map<
    string,
    Array<{
      municipality: string;
      appliesToMotorcycles: boolean;
      digitRule: MotoDigitRule;
      timeWindows: string | null;
    }>
  >();

  for (const r of COLOMBIA_PICO_Y_PLACA_CATALOG) {
    const arr = byDept.get(r.department) ?? [];
    arr.push({
      municipality: r.municipality,
      appliesToMotorcycles: r.appliesToMotorcycles,
      digitRule: r.digitRule,
      timeWindows: r.timeWindows,
    });
    byDept.set(r.department, arr);
  }

  return Array.from(byDept.entries())
    .map(([department, municipalities]) => ({
      department,
      municipalities: municipalities.toSorted((a, b) =>
        a.municipality.localeCompare(b.municipality, "es"),
      ),
    }))
    .toSorted((a, b) => a.department.localeCompare(b.department, "es"));
}
