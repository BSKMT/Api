import {
  COLOMBIA_DANE_CITIES_ANDINA,
  type ColombianDaneCity,
} from "./sura-dane-catalog-andina.data";
import { COLOMBIA_DANE_CITIES_REGIONES } from "./sura-dane-catalog-regiones.data";

export type { ColombianDaneCity };

/**
 * Authoritative Colombian DANE Centro Poblado (8 digits) & Department (`COxx`) catalog
 * covering all 32 departments + Bogotá D.C. and high-density motorcycle corridors.
 */
export const COLOMBIA_DANE_CITIES: readonly ColombianDaneCity[] = [
  ...COLOMBIA_DANE_CITIES_ANDINA,
  ...COLOMBIA_DANE_CITIES_REGIONES,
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
