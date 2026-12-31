import {
  normalizeGeo,
  type CityPicoYPlacaRule,
} from "./pico-y-placa-colombia.types";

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

export const RESTRICTED_PICO_Y_PLACA_RULES: CityPicoYPlacaRule[] = [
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
];
