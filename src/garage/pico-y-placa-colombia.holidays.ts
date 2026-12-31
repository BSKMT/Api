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

export function addDaysUtc(base: Date, days: number): Date {
  return new Date(base.getTime() + days * 86_400_000);
}

function nextMondayEmiliani(year: number, month1: number, day: number): Date {
  const d = new Date(Date.UTC(year, month1 - 1, day));
  const dow = d.getUTCDay();
  if (dow === 1) return d;
  const delta = dow === 0 ? 1 : 8 - dow;
  return addDaysUtc(d, delta);
}

export function toIsoDate(d: Date): string {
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
