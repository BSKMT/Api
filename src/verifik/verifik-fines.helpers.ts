import type {
  VerifikFinesItem,
  VerifikFinesRecord,
} from "./verifik.interfaces";

export function toSafeStr(val: unknown, fallback = ""): string {
  if (typeof val === "string") return val.trim();
  if (typeof val === "number" || typeof val === "boolean") return String(val);
  return fallback;
}

export function parseCopAmount(amountRaw: unknown): number {
  if (typeof amountRaw === "number" && Number.isFinite(amountRaw)) {
    return amountRaw;
  }
  if (typeof amountRaw === "string") {
    const digits = amountRaw.replace(/\D/g, "");
    return digits ? Number(digits) || 0 : 0;
  }
  return 0;
}

/**
 * Unwraps Verifik SIMIT nested payload shapes (both standard `data` and
 * legacy double-wrapped `{ value: { value: { data } } }`).
 */
export function unwrapSimitPayload(raw: unknown): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return raw;
  }
  let current = raw as Record<string, unknown>;
  for (let depth = 0; depth < 3; depth++) {
    if (
      current.value &&
      typeof current.value === "object" &&
      !Array.isArray(current.value)
    ) {
      current = current.value as Record<string, unknown>;
      continue;
    }
    if (
      current.data &&
      typeof current.data === "object" &&
      !Array.isArray(current.data)
    ) {
      current = current.data as Record<string, unknown>;
      continue;
    }
    break;
  }
  return current;
}

function extractFirstInfraction(
  itemObj: Record<string, unknown>,
): Record<string, unknown> | null {
  if (
    !Array.isArray(itemObj.infracciones) ||
    itemObj.infracciones.length === 0
  ) {
    return null;
  }
  const first: unknown = itemObj.infracciones[0];
  return first && typeof first === "object"
    ? (first as Record<string, unknown>)
    : null;
}

function parseFineItem(item: unknown): VerifikFinesItem | null {
  if (!item || typeof item !== "object") {
    return null;
  }
  const itemObj = item as Record<string, unknown>;
  const firstInfraction = extractFirstInfraction(itemObj);
  const amountRaw =
    itemObj.valorPagar ??
    itemObj.pendingBalance ??
    itemObj.valor ??
    itemObj.total ??
    itemObj.balance ??
    itemObj.amount ??
    firstInfraction?.valorInfraccion;
  const amount = parseCopAmount(amountRaw);

  const authorityFallback = itemObj.impositionMedium
    ? "Secretaría Distrital de Movilidad"
    : "Secretaría de Movilidad";

  return {
    id: toSafeStr(
      itemObj.numeroComparendo ??
        itemObj["NúmeroComparendo"] ??
        itemObj.number ??
        itemObj.id ??
        itemObj.consecutivo ??
        itemObj.numero,
    ),
    infractionCode: toSafeStr(
      itemObj.codigoInfraccion ??
        firstInfraction?.codigoInfraccion ??
        itemObj.infraccion ??
        itemObj.codigo ??
        itemObj.type,
    ),
    description: toSafeStr(
      itemObj.descripcionInfraccion ??
        firstInfraction?.descripcionInfraccion ??
        itemObj.descripcion ??
        itemObj.detalle ??
        itemObj.concepto ??
        itemObj.impositionMedium ??
        itemObj.type,
      "Comparendo de tránsito",
    ),
    amount,
    date: toSafeStr(
      itemObj.fechaComparendo ??
        itemObj.impositionDate ??
        itemObj.fecha ??
        itemObj.date,
    ),
    status: toSafeStr(
      itemObj.estadoComparendo ?? itemObj.status ?? itemObj.estado,
      "PENDIENTE",
    ),
    authority: toSafeStr(
      itemObj.organismoTransito ??
        itemObj.secretariaComparendo ??
        itemObj.secretaria ??
        itemObj.entidad,
      authorityFallback,
    ),
    plate: toSafeStr(itemObj.placa ?? itemObj.placavehiculo ?? itemObj.plate),
  };
}

function resolveFinesList(raw: unknown): unknown[] {
  const unwrapped = unwrapSimitPayload(raw);
  if (Array.isArray(unwrapped)) {
    return unwrapped;
  }
  if (unwrapped && typeof unwrapped === "object") {
    const dataObj = unwrapped as Record<string, unknown>;
    const candidate =
      dataObj.fines ??
      dataObj.comparendos ??
      dataObj.multas ??
      dataObj.infracciones ??
      dataObj.data;
    if (Array.isArray(candidate)) {
      return candidate;
    }
  }
  return [];
}

export function normalizeFines(
  raw: unknown,
  status: VerifikFinesRecord["status"] = "VERIFICADO",
  message?: string,
): VerifikFinesRecord {
  const now = new Date().toISOString();
  const rawList = resolveFinesList(raw);
  const finesArray: VerifikFinesItem[] = [];
  let totalAmount = 0;

  for (const item of rawList) {
    const parsed = parseFineItem(item);
    if (parsed) {
      finesArray.push(parsed);
      totalAmount += parsed.amount;
    }
  }

  return {
    hasFines: finesArray.length > 0,
    totalFines: finesArray.length,
    totalAmount,
    fines: finesArray,
    lastCheckedAt: now,
    status,
    ...(message ? { message } : {}),
  };
}
