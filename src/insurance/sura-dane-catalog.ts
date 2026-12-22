export interface ColombianDaneCity {
  /** 8-digit DANE Centro Poblado code required by SURA (e.g., 11001000) */
  daneCode: string;
  /** SURA department code format CO + 2-digit DANE dept code (e.g., CO11) */
  departmentCode: string;
  departmentName: string;
  cityName: string;
}

/**
 * Authoritative Colombian DANE Centro Poblado (8 digits) & Department (`COxx`) catalog
 * covering all 32 departments + Bogotá D.C. and high-density motorcycle corridors.
 */
export const COLOMBIA_DANE_CITIES: readonly ColombianDaneCity[] = [
  // Bogotá D.C. & Cundinamarca
  {
    daneCode: "11001000",
    departmentCode: "CO11",
    departmentName: "Bogotá D.C.",
    cityName: "Bogotá D.C.",
  },
  {
    daneCode: "25754000",
    departmentCode: "CO25",
    departmentName: "Cundinamarca",
    cityName: "Soacha",
  },
  {
    daneCode: "25175000",
    departmentCode: "CO25",
    departmentName: "Cundinamarca",
    cityName: "Chía",
  },
  {
    daneCode: "25126000",
    departmentCode: "CO25",
    departmentName: "Cundinamarca",
    cityName: "Cajicá",
  },
  {
    daneCode: "25899000",
    departmentCode: "CO25",
    departmentName: "Cundinamarca",
    cityName: "Zipaquirá",
  },
  {
    daneCode: "25473000",
    departmentCode: "CO25",
    departmentName: "Cundinamarca",
    cityName: "Mosquera",
  },
  {
    daneCode: "25286000",
    departmentCode: "CO25",
    departmentName: "Cundinamarca",
    cityName: "Funza",
  },
  {
    daneCode: "25430000",
    departmentCode: "CO25",
    departmentName: "Cundinamarca",
    cityName: "Madrid",
  },
  {
    daneCode: "25269000",
    departmentCode: "CO25",
    departmentName: "Cundinamarca",
    cityName: "Facatativá",
  },
  {
    daneCode: "25290000",
    departmentCode: "CO25",
    departmentName: "Cundinamarca",
    cityName: "Fusagasugá",
  },
  {
    daneCode: "25307000",
    departmentCode: "CO25",
    departmentName: "Cundinamarca",
    cityName: "Girardot",
  },
  {
    daneCode: "25214000",
    departmentCode: "CO25",
    departmentName: "Cundinamarca",
    cityName: "Cota",
  },
  {
    daneCode: "25377000",
    departmentCode: "CO25",
    departmentName: "Cundinamarca",
    cityName: "La Calera",
  },
  {
    daneCode: "25758000",
    departmentCode: "CO25",
    departmentName: "Cundinamarca",
    cityName: "Sopó",
  },
  {
    daneCode: "25817000",
    departmentCode: "CO25",
    departmentName: "Cundinamarca",
    cityName: "Tocancipá",
  },
  // Antioquia
  {
    daneCode: "05001000",
    departmentCode: "CO05",
    departmentName: "Antioquia",
    cityName: "Medellín",
  },
  {
    daneCode: "05088000",
    departmentCode: "CO05",
    departmentName: "Antioquia",
    cityName: "Bello",
  },
  {
    daneCode: "05266000",
    departmentCode: "CO05",
    departmentName: "Antioquia",
    cityName: "Envigado",
  },
  {
    daneCode: "05360000",
    departmentCode: "CO05",
    departmentName: "Antioquia",
    cityName: "Itagüí",
  },
  {
    daneCode: "05631000",
    departmentCode: "CO05",
    departmentName: "Antioquia",
    cityName: "Sabaneta",
  },
  {
    daneCode: "05615000",
    departmentCode: "CO05",
    departmentName: "Antioquia",
    cityName: "Rionegro",
  },
  {
    daneCode: "05380000",
    departmentCode: "CO05",
    departmentName: "Antioquia",
    cityName: "La Estrella",
  },
  {
    daneCode: "05129000",
    departmentCode: "CO05",
    departmentName: "Antioquia",
    cityName: "Caldas",
  },
  {
    daneCode: "05212000",
    departmentCode: "CO05",
    departmentName: "Antioquia",
    cityName: "Copacabana",
  },
  {
    daneCode: "05045000",
    departmentCode: "CO05",
    departmentName: "Antioquia",
    cityName: "Apartadó",
  },
  // Valle del Cauca
  {
    daneCode: "76001000",
    departmentCode: "CO76",
    departmentName: "Valle del Cauca",
    cityName: "Cali",
  },
  {
    daneCode: "76520000",
    departmentCode: "CO76",
    departmentName: "Valle del Cauca",
    cityName: "Palmira",
  },
  {
    daneCode: "76364000",
    departmentCode: "CO76",
    departmentName: "Valle del Cauca",
    cityName: "Jamundí",
  },
  {
    daneCode: "76892000",
    departmentCode: "CO76",
    departmentName: "Valle del Cauca",
    cityName: "Yumbo",
  },
  {
    daneCode: "76109000",
    departmentCode: "CO76",
    departmentName: "Valle del Cauca",
    cityName: "Buenaventura",
  },
  {
    daneCode: "76834000",
    departmentCode: "CO76",
    departmentName: "Valle del Cauca",
    cityName: "Tuluá",
  },
  {
    daneCode: "76111000",
    departmentCode: "CO76",
    departmentName: "Valle del Cauca",
    cityName: "Guadalajara de Buga",
  },
  {
    daneCode: "76147000",
    departmentCode: "CO76",
    departmentName: "Valle del Cauca",
    cityName: "Cartago",
  },
  // Atlántico & Caribe
  {
    daneCode: "08001000",
    departmentCode: "CO08",
    departmentName: "Atlántico",
    cityName: "Barranquilla",
  },
  {
    daneCode: "08758000",
    departmentCode: "CO08",
    departmentName: "Atlántico",
    cityName: "Soledad",
  },
  {
    daneCode: "08573000",
    departmentCode: "CO08",
    departmentName: "Atlántico",
    cityName: "Puerto Colombia",
  },
  {
    daneCode: "13001000",
    departmentCode: "CO13",
    departmentName: "Bolívar",
    cityName: "Cartagena de Indias",
  },
  {
    daneCode: "47001000",
    departmentCode: "CO47",
    departmentName: "Magdalena",
    cityName: "Santa Marta",
  },
  {
    daneCode: "20001000",
    departmentCode: "CO20",
    departmentName: "Cesar",
    cityName: "Valledupar",
  },
  {
    daneCode: "23001000",
    departmentCode: "CO23",
    departmentName: "Córdoba",
    cityName: "Montería",
  },
  {
    daneCode: "70001000",
    departmentCode: "CO70",
    departmentName: "Sucre",
    cityName: "Sincelejo",
  },
  {
    daneCode: "44001000",
    departmentCode: "CO44",
    departmentName: "La Guajira",
    cityName: "Riohacha",
  },
  {
    daneCode: "88001000",
    departmentCode: "CO88",
    departmentName: "San Andrés y Providencia",
    cityName: "San Andrés",
  },
  // Santanderes
  {
    daneCode: "68001000",
    departmentCode: "CO68",
    departmentName: "Santander",
    cityName: "Bucaramanga",
  },
  {
    daneCode: "68276000",
    departmentCode: "CO68",
    departmentName: "Santander",
    cityName: "Floridablanca",
  },
  {
    daneCode: "68307000",
    departmentCode: "CO68",
    departmentName: "Santander",
    cityName: "Girón",
  },
  {
    daneCode: "68547000",
    departmentCode: "CO68",
    departmentName: "Santander",
    cityName: "Piedecuesta",
  },
  {
    daneCode: "68081000",
    departmentCode: "CO68",
    departmentName: "Santander",
    cityName: "Barrancabermeja",
  },
  {
    daneCode: "68679000",
    departmentCode: "CO68",
    departmentName: "Santander",
    cityName: "San Gil",
  },
  {
    daneCode: "54001000",
    departmentCode: "CO54",
    departmentName: "Norte de Santander",
    cityName: "Cúcuta",
  },
  // Eje Cafetero
  {
    daneCode: "66001000",
    departmentCode: "CO66",
    departmentName: "Risaralda",
    cityName: "Pereira",
  },
  {
    daneCode: "66170000",
    departmentCode: "CO66",
    departmentName: "Risaralda",
    cityName: "Dosquebradas",
  },
  {
    daneCode: "17001000",
    departmentCode: "CO17",
    departmentName: "Caldas",
    cityName: "Manizales",
  },
  {
    daneCode: "63001000",
    departmentCode: "CO63",
    departmentName: "Quindío",
    cityName: "Armenia",
  },
  // Boyacá, Tolima, Huila & Meta
  {
    daneCode: "15001000",
    departmentCode: "CO15",
    departmentName: "Boyacá",
    cityName: "Tunja",
  },
  {
    daneCode: "15238000",
    departmentCode: "CO15",
    departmentName: "Boyacá",
    cityName: "Duitama",
  },
  {
    daneCode: "15759000",
    departmentCode: "CO15",
    departmentName: "Boyacá",
    cityName: "Sogamoso",
  },
  {
    daneCode: "73001000",
    departmentCode: "CO73",
    departmentName: "Tolima",
    cityName: "Ibagué",
  },
  {
    daneCode: "41001000",
    departmentCode: "CO41",
    departmentName: "Huila",
    cityName: "Neiva",
  },
  {
    daneCode: "50001000",
    departmentCode: "CO50",
    departmentName: "Meta",
    cityName: "Villavicencio",
  },
  // Sur, Pacífico y Orinoquía/Amazonía
  {
    daneCode: "19001000",
    departmentCode: "CO19",
    departmentName: "Cauca",
    cityName: "Popayán",
  },
  {
    daneCode: "52001000",
    departmentCode: "CO52",
    departmentName: "Nariño",
    cityName: "Pasto",
  },
  {
    daneCode: "18001000",
    departmentCode: "CO18",
    departmentName: "Caquetá",
    cityName: "Florencia",
  },
  {
    daneCode: "27001000",
    departmentCode: "CO27",
    departmentName: "Chocó",
    cityName: "Quibdó",
  },
  {
    daneCode: "85001000",
    departmentCode: "CO85",
    departmentName: "Casanare",
    cityName: "Yopal",
  },
  {
    daneCode: "81001000",
    departmentCode: "CO81",
    departmentName: "Arauca",
    cityName: "Arauca",
  },
  {
    daneCode: "86001000",
    departmentCode: "CO86",
    departmentName: "Putumayo",
    cityName: "Mocoa",
  },
  {
    daneCode: "91001000",
    departmentCode: "CO91",
    departmentName: "Amazonas",
    cityName: "Leticia",
  },
  {
    daneCode: "94001000",
    departmentCode: "CO94",
    departmentName: "Guainía",
    cityName: "Inírida",
  },
  {
    daneCode: "95001000",
    departmentCode: "CO95",
    departmentName: "Guaviare",
    cityName: "San José del Guaviare",
  },
  {
    daneCode: "97001000",
    departmentCode: "CO97",
    departmentName: "Vaupés",
    cityName: "Mitú",
  },
  {
    daneCode: "99001000",
    departmentCode: "CO99",
    departmentName: "Vichada",
    cityName: "Puerto Carreño",
  },
];

const BY_DANE_CODE = new Map<string, ColombianDaneCity>(
  COLOMBIA_DANE_CITIES.map((city) => [city.daneCode, city]),
);

function normalizeSearchToken(raw: string): string {
  return raw
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim()
    .toLowerCase();
}

export function findDaneCityByCode(
  code?: string | null,
): ColombianDaneCity | null {
  if (!code) return null;
  return BY_DANE_CODE.get(code.trim()) ?? null;
}

export function deriveDepartmentCodeFromDaneCity(daneCode: string): string {
  const known = findDaneCityByCode(daneCode);
  if (known) return known.departmentCode;
  if (/^\d{8}$/.test(daneCode)) {
    return `CO${daneCode.slice(0, 2)}`;
  }
  return "CO11";
}

export function findDaneCityByName(
  cityName?: string | null,
  departmentName?: string | null,
): ColombianDaneCity | null {
  const cityToken = normalizeSearchToken(cityName ?? "");
  if (!cityToken) return null;
  const deptToken = normalizeSearchToken(departmentName ?? "");

  if (deptToken) {
    const exactBoth = COLOMBIA_DANE_CITIES.find(
      (c) =>
        normalizeSearchToken(c.cityName) === cityToken &&
        normalizeSearchToken(c.departmentName).includes(deptToken),
    );
    if (exactBoth) return exactBoth;
  }

  const exactCity = COLOMBIA_DANE_CITIES.find(
    (c) => normalizeSearchToken(c.cityName) === cityToken,
  );
  if (exactCity) return exactCity;

  return (
    COLOMBIA_DANE_CITIES.find((c) =>
      normalizeSearchToken(c.cityName).includes(cityToken),
    ) ?? null
  );
}

export function searchDaneCities(
  query?: string | null,
  limit = 50,
): ColombianDaneCity[] {
  const safeLimit = Math.min(Math.max(1, limit), 100);
  const q = normalizeSearchToken(query ?? "");
  if (!q) {
    return COLOMBIA_DANE_CITIES.slice(0, safeLimit);
  }
  return COLOMBIA_DANE_CITIES.filter(
    (c) =>
      c.daneCode.startsWith(q) ||
      normalizeSearchToken(c.cityName).includes(q) ||
      normalizeSearchToken(c.departmentName).includes(q),
  ).slice(0, safeLimit);
}
