export type MotoDigitRule = "FIRST_DIGIT" | "LAST_DIGIT" | "EXEMPT";

export interface CityPicoYPlacaRule {
  id: string;
  department: string;
  municipality: string;
  aliases: string[];
  appliesToMotorcycles: boolean;
  digitRule: MotoDigitRule;
  /** Map dayOfWeek (1=Mon .. 6=Sat) -> restricted numeric digits [0-9] */
  weekdayDigits: Partial<Record<number, number[]>>;
  timeWindows: string | null;
  exemptHolidays: boolean;
  /** E.g. Cartagena Día sin Moto (2nd & last Friday) */
  specialRuleNote?: string | null;
  zoneNote: string;
  officialSourceUrl: string;
  validUntil: string;
  lastVerifiedAt: string;
}

export interface PicoYPlacaDayStatus {
  date: string; // YYYY-MM-DD
  dayShort: string; // LU, MA, MI, JU, VI, SÁ, DO
  dayNumber: number;
  isToday: boolean;
  isHoliday: boolean;
  restricted: boolean;
  hours: string | null;
  reason: string;
}

export interface PicoYPlacaEvaluation {
  plate: string;
  firstDigit: number | null;
  lastDigit: number | null;
  appliedDigit: number | null;
  appliedDigitLabel: string;
  department: string;
  municipality: string;
  isVerifiedCity: boolean;
  appliesToMotorcycles: boolean;
  hasRestrictionToday: boolean;
  restrictionHours: string | null;
  headline: string;
  detailMessage: string;
  zoneNote: string;
  officialSourceUrl: string | null;
  validUntil: string | null;
  lastVerifiedAt: string | null;
  weekCalendar: PicoYPlacaDayStatus[];
}

export function normalizeGeo(raw: string): string {
  return (raw || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}
