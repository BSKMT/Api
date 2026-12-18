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

const DAY_SHORTS_ES = ["DO", "LU", "MA", "MI", "JU", "VI", "SÁ"];

function normalizeGeo(raw: string): string {
  return (raw || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Computes Anonymous Gregorian Easter Sunday (month 1-12, day 1-31) for Colombia Ley Emiliani holidays.
 */
function computeEasterUtc(year: number): Date {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return new Date(Date.UTC(year, month - 1, day));
}

function addDaysUtc(base: Date, days: number): Date {
  return new Date(base.getTime() + days * 86_400_000);
}

function nextMondayEmiliani(year: number, month1: number, day: number): Date {
  const d = new Date(Date.UTC(year, month1 - 1, day));
  const dow = d.getUTCDay();
  if (dow === 1) return d;
  const delta = dow === 0 ? 1 : 8 - dow;
  return addDaysUtc(d, delta);
}

function toIsoDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

const holidayCache = new Map<number, Set<string>>();

export function getColombiaHolidaysSet(year: number): Set<string> {
  const existing = holidayCache.get(year);
  if (existing) return existing;

  const easter = computeEasterUtc(year);
  const dates: Date[] = [
    // Fixed Colombian holidays
    new Date(Date.UTC(year, 0, 1)), // Año Nuevo
    new Date(Date.UTC(year, 4, 1)), // Día del Trabajo
    new Date(Date.UTC(year, 6, 20)), // Independencia
    new Date(Date.UTC(year, 7, 7)), // Batalla de Boyacá
    new Date(Date.UTC(year, 11, 8)), // Inmaculada Concepción
    new Date(Date.UTC(year, 11, 25)), // Navidad
    // Easter-relative holidays
    addDaysUtc(easter, -3), // Jueves Santo
    addDaysUtc(easter, -2), // Viernes Santo
    addDaysUtc(easter, 43), // Ascensión del Señor (Lunes)
    addDaysUtc(easter, 64), // Corpus Christi (Lunes)
    addDaysUtc(easter, 71), // Sagrado Corazón (Lunes)
    // Ley Emiliani (shifted to Monday)
    nextMondayEmiliani(year, 1, 6), // Reyes Magos
    nextMondayEmiliani(year, 3, 19), // San José
    nextMondayEmiliani(year, 6, 29), // San Pedro y San Pablo
    nextMondayEmiliani(year, 8, 15), // Asunción de la Virgen
    nextMondayEmiliani(year, 10, 12), // Día de la Raza
    nextMondayEmiliani(year, 11, 1), // Todos los Santos
    nextMondayEmiliani(year, 11, 11), // Independencia de Cartagena
  ];

  const set = new Set(dates.map(toIsoDate));
  holidayCache.set(year, set);
  return set;
}

const MEDELLIN_AMVA_DIGITS: Partial<Record<number, number[]>> = {
  1: [6, 9],
  2: [5, 7],
  3: [1, 8],
  4: [0, 2],
  5: [3, 4],
};

function makeAmvaRule(
  municipality: string,
  aliases: string[] = [],
): CityPicoYPlacaRule {
  return {
    id: `antioquia-${normalizeGeo(municipality).replace(/\s+/g, "-")}`,
    department: "Antioquia",
    municipality,
    aliases,
    appliesToMotorcycles: true,
    digitRule: "FIRST_DIGIT",
    weekdayDigits: MEDELLIN_AMVA_DIGITS,
    timeWindows: "05:00 – 20:00",
    exemptHolidays: true,
    zoneNote:
      "Aplica para motos de 2 y 4 tiempos según el PRIMER dígito numérico de la placa en el Área Metropolitana del Valle de Aburrá (vías de conexión regional exentas según decreto vigente).",
    officialSourceUrl:
      "https://www.medellin.gov.co/es/secretaria-de-movilidad/pico-y-placa/",
    validUntil: "2027-02-28",
    lastVerifiedAt: "2026-12-01",
  };
}

const BUCARAMANGA_AMB_DIGITS: Partial<Record<number, number[]>> = {
  1: [3, 4],
  2: [5, 6],
  3: [7, 8],
  4: [9, 0],
  5: [1, 2],
};

function makeBucaramangaRule(municipality: string): CityPicoYPlacaRule {
  return {
    id: `santander-${normalizeGeo(municipality).replace(/\s+/g, "-")}`,
    department: "Santander",
    municipality,
    aliases: [],
    appliesToMotorcycles: true,
    digitRule: "LAST_DIGIT",
    weekdayDigits: BUCARAMANGA_AMB_DIGITS,
    timeWindows: "06:00 – 20:00",
    exemptHolidays: true,
    specialRuleNote:
      "Sábados con rotación quincenal de 09:00 a 13:00 según Dirección de Tránsito.",
    zoneNote:
      "Aplica para motocicletas en el Área Metropolitana de Bucaramanga según el ÚLTIMO dígito numérico de la placa.",
    officialSourceUrl: "https://www.transitobucaramanga.gov.co/",
    validUntil: "2027-03-31",
    lastVerifiedAt: "2026-12-01",
  };
}

function makeExemptCity(
  department: string,
  municipality: string,
  zoneNote: string,
  officialSourceUrl: string,
  aliases: string[] = [],
): CityPicoYPlacaRule {
  return {
    id: `${normalizeGeo(department).replace(/\s+/g, "-")}-${normalizeGeo(municipality).replace(/\s+/g, "-")}`,
    department,
    municipality,
    aliases,
    appliesToMotorcycles: false,
    digitRule: "EXEMPT",
    weekdayDigits: {},
    timeWindows: null,
    exemptHolidays: true,
    zoneNote,
    officialSourceUrl,
    validUntil: "2027-12-31",
    lastVerifiedAt: "2026-12-01",
  };
}

export const COLOMBIA_PICO_Y_PLACA_CATALOG: CityPicoYPlacaRule[] = [
  makeExemptCity(
    "Bogotá D.C.",
    "Bogotá",
    "Las motocicletas particulares están exentas de Pico y Placa general en Bogotá D.C. Verifica restricciones excepcionales por alertas ambientales o decretos temporales.",
    "https://www.movilidadbogota.gov.co/web/pico-y-placa",
    ["bogota dc", "bogota d c", "santafe de bogota"],
  ),
  // Antioquia — Valle de Aburrá
  makeAmvaRule("Medellín", ["medellin"]),
  makeAmvaRule("Envigado"),
  makeAmvaRule("Bello"),
  makeAmvaRule("Itagüí", ["itagui"]),
  makeAmvaRule("Sabaneta"),
  makeAmvaRule("La Estrella"),
  makeAmvaRule("Caldas"),
  makeAmvaRule("Copacabana"),
  // Santander — AMB
  makeBucaramangaRule("Bucaramanga"),
  makeBucaramangaRule("Floridablanca"),
  makeBucaramangaRule("Girón"),
  makeBucaramangaRule("Piedecuesta"),
  // Quindío
  {
    id: "quindio-armenia",
    department: "Quindío",
    municipality: "Armenia",
    aliases: [],
    appliesToMotorcycles: true,
    digitRule: "LAST_DIGIT",
    weekdayDigits: {
      1: [5, 6],
      2: [7, 8],
      3: [9, 0],
      4: [1, 2],
      5: [3, 4],
    },
    timeWindows: "07:00 – 08:30, 17:30 – 19:00",
    exemptHolidays: true,
    zoneNote:
      "La restricción aplica dentro del cuadrante delimitado del centro y corredores principales de Armenia. Fuera de esa zona puedes circular.",
    officialSourceUrl: "https://www.armenia.gov.co/",
    validUntil: "2027-02-28",
    lastVerifiedAt: "2026-12-01",
  },
  // Risaralda
  {
    id: "risaralda-pereira",
    department: "Risaralda",
    municipality: "Pereira",
    aliases: [],
    appliesToMotorcycles: true,
    digitRule: "FIRST_DIGIT",
    weekdayDigits: {
      1: [0, 1],
      2: [2, 3],
      3: [4, 5],
      4: [6, 7],
      5: [8, 9],
    },
    timeWindows: "06:00 – 20:00",
    exemptHolidays: true,
    zoneNote:
      "Aplica para motocicletas en Pereira y Dosquebradas según el PRIMER dígito numérico de la placa (vías nacionales periféricas exentas).",
    officialSourceUrl: "https://www.pereira.gov.co/",
    validUntil: "2027-06-30",
    lastVerifiedAt: "2026-12-01",
  },
  {
    id: "risaralda-dosquebradas",
    department: "Risaralda",
    municipality: "Dosquebradas",
    aliases: [],
    appliesToMotorcycles: true,
    digitRule: "FIRST_DIGIT",
    weekdayDigits: {
      1: [0, 1],
      2: [2, 3],
      3: [4, 5],
      4: [6, 7],
      5: [8, 9],
    },
    timeWindows: "06:00 – 20:00",
    exemptHolidays: true,
    zoneNote:
      "Aplica para motocicletas según el PRIMER dígito numérico de la placa en área urbana de Dosquebradas.",
    officialSourceUrl: "https://www.dosquebradas.gov.co/",
    validUntil: "2027-06-30",
    lastVerifiedAt: "2026-12-01",
  },
  // Bolívar
  {
    id: "bolivar-cartagena",
    department: "Bolívar",
    municipality: "Cartagena",
    aliases: ["cartagena de indias"],
    appliesToMotorcycles: true,
    digitRule: "LAST_DIGIT",
    weekdayDigits: {
      1: [1, 2],
      2: [3, 4],
      3: [5, 6],
      4: [7, 8],
      5: [9, 0],
    },
    timeWindows: "05:00 – 23:00",
    exemptHolidays: true,
    specialRuleNote:
      "Recuerda el Día sin Moto (2.º y último viernes de cada mes) y restricción de parrillero en barrios decretados por el DATT.",
    zoneNote:
      "Aplica para motocicletas en Cartagena según el ÚLTIMO dígito numérico de la placa y decretos vigentes del DATT.",
    officialSourceUrl: "https://www.transitocartagena.gov.co/",
    validUntil: "2027-06-30",
    lastVerifiedAt: "2026-12-01",
  },
  // Nariño
  {
    id: "narino-pasto",
    department: "Nariño",
    municipality: "Pasto",
    aliases: ["san juan de pasto"],
    appliesToMotorcycles: true,
    digitRule: "LAST_DIGIT",
    weekdayDigits: {
      1: [0, 1],
      2: [2, 3],
      3: [4, 5],
      4: [6, 7],
      5: [8, 9],
    },
    timeWindows: "07:30 – 19:00",
    exemptHolidays: true,
    zoneNote:
      "Aplica en zona urbana de Pasto para motos según el ÚLTIMO dígito numérico de la placa.",
    officialSourceUrl: "https://www.pasto.gov.co/",
    validUntil: "2027-06-30",
    lastVerifiedAt: "2026-12-01",
  },
  // Cauca
  {
    id: "cauca-popayan",
    department: "Cauca",
    municipality: "Popayán",
    aliases: [],
    appliesToMotorcycles: true,
    digitRule: "LAST_DIGIT",
    weekdayDigits: {
      1: [1, 2],
      2: [3, 4],
      3: [5, 6],
      4: [7, 8],
      5: [9, 0],
    },
    timeWindows: "07:00 – 20:00",
    exemptHolidays: true,
    zoneNote:
      "Aplica en el perímetro urbano de Popayán según el ÚLTIMO dígito numérico de la placa.",
    officialSourceUrl: "https://www.popayan.gov.co/",
    validUntil: "2027-06-30",
    lastVerifiedAt: "2026-12-01",
  },
  // Norte de Santander
  {
    id: "norte-de-santander-cucuta",
    department: "Norte de Santander",
    municipality: "Cúcuta",
    aliases: ["san jose de cucuta"],
    appliesToMotorcycles: true,
    digitRule: "LAST_DIGIT",
    weekdayDigits: {
      1: [1, 2],
      2: [3, 4],
      3: [5, 6],
      4: [7, 8],
      5: [9, 0],
    },
    timeWindows: "07:30 – 09:00, 11:30 – 13:30, 17:30 – 19:00",
    exemptHolidays: true,
    zoneNote:
      "Aplica en el polígono céntrico de Cúcuta según el ÚLTIMO dígito numérico de la placa.",
    officialSourceUrl: "https://cucuta.gov.co/",
    validUntil: "2027-06-30",
    lastVerifiedAt: "2026-12-01",
  },
  // Magdalena
  {
    id: "magdalena-santa-marta",
    department: "Magdalena",
    municipality: "Santa Marta",
    aliases: [],
    appliesToMotorcycles: true,
    digitRule: "LAST_DIGIT",
    weekdayDigits: {
      1: [1, 2],
      2: [3, 4],
      3: [5, 6],
      4: [7, 8],
      5: [9, 0],
    },
    timeWindows: "07:00 – 20:00",
    exemptHolidays: true,
    zoneNote:
      "Aplica en zona urbana de Santa Marta según el ÚLTIMO dígito numérico de la placa.",
    officialSourceUrl: "https://www.santamarta.gov.co/",
    validUntil: "2027-06-30",
    lastVerifiedAt: "2026-12-01",
  },
  // Exempt major Colombian cities & popular riding destinations
  makeExemptCity(
    "Valle del Cauca",
    "Cali",
    "Las motocicletas están exentas de Pico y Placa general en Santiago de Cali. Verifica decretos temporales de restricción nocturna o eventos especiales.",
    "https://www.cali.gov.co/movilidad/",
    ["santiago de cali"],
  ),
  makeExemptCity(
    "Caldas",
    "Manizales",
    "Las motocicletas están exentas de Pico y Placa general en Manizales.",
    "https://manizales.gov.co/",
  ),
  makeExemptCity(
    "Atlántico",
    "Barranquilla",
    "Las motocicletas particulares están exentas de Pico y Placa por dígito en Barranquilla (verifica restricciones de zona centro y horario nocturno).",
    "https://www.barranquilla.gov.co/transito",
  ),
  makeExemptCity(
    "Tolima",
    "Ibagué",
    "Las motocicletas están exentas de Pico y Placa general en Ibagué.",
    "https://www.ibague.gov.co/",
  ),
  makeExemptCity(
    "Meta",
    "Villavicencio",
    "Las motocicletas particulares están exentas de Pico y Placa por dígito en Villavicencio (verifica decretos locales de parrillero).",
    "https://www.villavicencio.gov.co/",
  ),
  makeExemptCity(
    "Huila",
    "Neiva",
    "Las motocicletas están exentas de Pico y Placa general en Neiva.",
    "https://www.alcaldianeiva.gov.co/",
  ),
  makeExemptCity(
    "Cundinamarca",
    "Soacha",
    "Las motocicletas están exentas del Pico y Placa regional de ingreso a Bogotá y Soacha.",
    "https://www.alcaldiasoacha.gov.co/",
  ),
  makeExemptCity(
    "Cundinamarca",
    "Chía",
    "Las motocicletas están exentas de Pico y Placa general en Chía.",
    "https://www.chia-cundinamarca.gov.co/",
  ),
  makeExemptCity(
    "Cundinamarca",
    "Zipaquirá",
    "Las motocicletas están exentas de Pico y Placa general en Zipaquirá.",
    "https://www.zipaquira-cundinamarca.gov.co/",
  ),
  makeExemptCity(
    "Cundinamarca",
    "Girardot",
    "Las motocicletas están exentas de Pico y Placa general en Girardot.",
    "https://www.girardot-cundinamarca.gov.co/",
  ),
  makeExemptCity(
    "Cundinamarca",
    "Fusagasugá",
    "Las motocicletas están exentas de Pico y Placa general en Fusagasugá.",
    "https://www.fusagasuga-cundinamarca.gov.co/",
  ),
  makeExemptCity(
    "Boyacá",
    "Tunja",
    "Las motocicletas están exentas de Pico y Placa general en Tunja.",
    "https://www.tunja-boyaca.gov.co/",
  ),
  makeExemptCity(
    "Boyacá",
    "Villa de Leyva",
    "Las motocicletas están exentas de Pico y Placa general en Villa de Leyva (verifica zonas peatonales del centro histórico).",
    "https://www.villadeleyva-boyaca.gov.co/",
  ),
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
