import type { ColombianDaneCity } from "./sura-dane-catalog-andina.data";

/**
 * Authoritative Colombian DANE Centro Poblado (8 digits) & Department (`COxx`) catalog:
 * Caribe, Santanderes, Eje Cafetero, Boyacá, Tolima, Huila, Meta, Sur, Pacífico,
 * Orinoquía, and Amazonía regions.
 */
export const COLOMBIA_DANE_CITIES_REGIONES: readonly ColombianDaneCity[] = [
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
