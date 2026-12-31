export interface ColombianDaneCity {
  /** 8-digit DANE Centro Poblado code required by SURA (e.g., 11001000) */
  daneCode: string;
  /** SURA department code format CO + 2-digit DANE dept code (e.g., CO11) */
  departmentCode: string;
  departmentName: string;
  cityName: string;
}

/**
 * Authoritative Colombian DANE Centro Poblado (8 digits) & Department (`COxx`) catalog:
 * Bogotá D.C., Cundinamarca, Antioquia, and Valle del Cauca corridors.
 */
export const COLOMBIA_DANE_CITIES_ANDINA: readonly ColombianDaneCity[] = [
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
];
