import {
  normalizeGeo,
  type CityPicoYPlacaRule,
} from "./pico-y-placa-colombia.types";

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

export const BOGOTA_EXEMPT_RULE: CityPicoYPlacaRule = makeExemptCity(
  "Bogotá D.C.",
  "Bogotá",
  "Las motocicletas particulares están exentas de Pico y Placa general en Bogotá D.C. Verifica restricciones excepcionales por alertas ambientales o decretos temporales.",
  "https://www.movilidadbogota.gov.co/web/pico-y-placa",
  ["bogota dc", "bogota d c", "santafe de bogota"],
);

// Exempt major Colombian cities & popular riding destinations
export const OTHER_EXEMPT_PICO_Y_PLACA_RULES: CityPicoYPlacaRule[] = [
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
