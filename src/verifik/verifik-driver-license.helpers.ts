import type {
  VerifikDriverLicenseRecord,
  VerifikPicoYPlacaRecord,
} from "./verifik.interfaces";
import { normalizeRuntDate } from "./verifik-runt.helpers";
import { toSafeStr } from "./verifik-fines.helpers";

function mapDriverLicenseStatus(
  rawStatus: string,
): VerifikDriverLicenseRecord["status"] {
  const upper = rawStatus.trim().toUpperCase();
  if (upper === "ACTIVA" || upper === "ACTIVO" || upper === "VIGENTE") {
    return "ACTIVA";
  }
  if (upper.includes("VENCID")) return "VENCIDA";
  if (upper.includes("SUSPEND")) return "SUSPENDIDA";
  if (upper.includes("CANCEL")) return "CANCELADA";
  return "NO_REGISTRA";
}

function getCategoryPriorityScore(category: string): number {
  const upper = category.trim().toUpperCase();
  if (upper === "A2") return 0;
  if (upper === "A1") return 1;
  if (upper.startsWith("A")) return 2;
  return 10;
}

function parseInfractionsFlag(rawInfractions: unknown): boolean | null {
  if (!rawInfractions || typeof rawInfractions !== "object") return null;
  const tieneMultas = toSafeStr(
    (rawInfractions as Record<string, unknown>).tieneMultas,
  ).toUpperCase();
  if (tieneMultas === "SI" || tieneMultas === "SÍ" || tieneMultas === "YES") {
    return true;
  }
  if (tieneMultas === "NO") return false;
  return null;
}

/**
 * Normalizes official Verifik RUNT conductor responses (`/v2/co/runt/conductor`
 * and `/v3/co/runt/conductor`), prioritizing active motorcycle categories (`A2` > `A1`)
 * over car/commercial categories (`B*`, `C*`) and inactive historical records.
 */
export function normalizeDriverLicense(
  raw: unknown,
  documentType: string,
  documentNumber: string,
): VerifikDriverLicenseRecord {
  if (!raw || typeof raw !== "object") {
    return {
      documentNumber,
      documentType,
      status: "NO_REGISTRA",
      categories: [],
      activeCategories: [],
      primaryCategory: null,
      licenceNumber: null,
      authority: null,
      restrictions: null,
      hasInfractions: null,
      expeditionDate: null,
      expiryDate: null,
    };
  }

  const d = raw as Record<string, unknown>;
  let rawList: unknown[] = [];
  if (Array.isArray(d.licenses)) {
    rawList = d.licenses;
  } else if (Array.isArray(d.categorias)) {
    rawList = d.categorias;
  } else if (Array.isArray(d.categories)) {
    rawList = d.categories;
  }

  const parsedCategories = rawList
    .map((entry) => {
      const rec = (entry && typeof entry === "object" ? entry : {}) as Record<
        string,
        unknown
      >;
      const category = toSafeStr(rec.category ?? rec.categoria).toUpperCase();
      if (!category) return null;
      const authority =
        toSafeStr(
          rec.otExpide ?? rec.authorityTransit ?? rec.organismoTransito,
        ) || null;
      const restrictions =
        toSafeStr(rec.restrictions ?? rec.restricciones) || null;
      const licenceNumber =
        toSafeStr(
          rec.licenceNumber ?? rec.licenseNumber ?? rec.numeroLicencia,
        ) || null;
      return {
        category,
        validUntil: normalizeRuntDate(
          rec.dueDate ?? rec.fechaVencimiento ?? rec.validUntil,
        ),
        expeditionDate: normalizeRuntDate(
          rec.expeditionDate ?? rec.fechaExpedicion,
        ),
        status: toSafeStr(rec.status ?? rec.estado).toUpperCase(),
        licenceNumber,
        authority,
        restrictions,
      };
    })
    .filter((c): c is NonNullable<typeof c> => c !== null);

  const isActive = (status: string): boolean =>
    status === "ACTIVA" || status === "ACTIVO" || status === "VIGENTE";

  const activeList = parsedCategories
    .filter((c) => isActive(c.status))
    .sort(
      (a, b) =>
        getCategoryPriorityScore(a.category) -
        getCategoryPriorityScore(b.category),
    );
  const nonActiveMoto = parsedCategories
    .filter((c) => getCategoryPriorityScore(c.category) < 10)
    .sort(
      (a, b) =>
        getCategoryPriorityScore(a.category) -
        getCategoryPriorityScore(b.category),
    );

  const primaryLicense =
    activeList[0] ?? nonActiveMoto[0] ?? parsedCategories[0] ?? null;

  const activeCategories = Array.from(
    new Set(activeList.map((c) => c.category)),
  );

  // Deduplicate historical entries in returned list (active first, then latest by category)
  const dedupedCategories = [
    ...activeList,
    ...parsedCategories.filter((c) => !isActive(c.status)),
  ].slice(0, 12);

  const resolvedStatus = mapDriverLicenseStatus(
    primaryLicense?.status ||
      toSafeStr(d.driverStatus ?? d.citizenStatus ?? d.estado),
  );

  const firstRestriction =
    primaryLicense?.restrictions ??
    activeList.find((c) => Boolean(c.restrictions))?.restrictions ??
    null;

  return {
    documentNumber: toSafeStr(d.documentNumber, documentNumber),
    documentType: toSafeStr(d.documentType, documentType),
    status: parsedCategories.length > 0 ? resolvedStatus : "NO_REGISTRA",
    categories: dedupedCategories,
    activeCategories,
    primaryCategory: primaryLicense?.category ?? null,
    licenceNumber: primaryLicense?.licenceNumber ?? null,
    authority: primaryLicense?.authority ?? null,
    restrictions: firstRestriction,
    hasInfractions: parseInfractionsFlag(d.infractions),
    expeditionDate:
      primaryLicense?.expeditionDate ??
      normalizeRuntDate(d.fechaExpedicion ?? d.expeditionDate),
    expiryDate:
      primaryLicense?.validUntil ??
      normalizeRuntDate(d.fechaVencimiento ?? d.dueDate),
  };
}

export function calculatePicoYPlaca(
  plate: string,
  city = "bogota",
): VerifikPicoYPlacaRecord {
  const cleanPlate = (plate || "").trim().toUpperCase();
  const now = new Date();
  const dayOfWeek = now.getDay(); // 0 Sun, 6 Sat

  // En Bogotá, las motos particulares no tienen restricción general permanente de pico y placa
  if (city.toLowerCase() === "bogota") {
    return {
      plate: cleanPlate,
      hasRestrictionToday: false,
      restrictionHours: null,
      city: "Bogotá D.C.",
      nextRestrictionDate: null,
      message: "Exenta de Pico y Placa general para motocicletas en Bogotá.",
    };
  }

  // En Medellín: pico y placa para motos de 2 tiempos y 4 tiempos rige de lunes a viernes según primer dígito
  const firstDigitMatch = /\d/.exec(cleanPlate);
  const firstDigit = firstDigitMatch ? Number(firstDigitMatch[0]) : 0;
  const isWeekend = dayOfWeek === 0 || dayOfWeek === 6;

  return {
    plate: cleanPlate,
    hasRestrictionToday: !isWeekend && firstDigit % 2 === dayOfWeek % 2,
    restrictionHours: isWeekend ? null : "05:00 a 20:00",
    city: "Medellín",
    nextRestrictionDate: isWeekend ? "Lunes próximo según rotación" : null,
    message: isWeekend
      ? "Sin restricción de fin de semana."
      : "Sujeto a rotación semestral de dígitos de Medellín.",
  };
}
