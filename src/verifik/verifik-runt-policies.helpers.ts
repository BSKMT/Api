import type { VerifikSoatRecord, VerifikRtmRecord } from "./verifik.interfaces";
import {
  extractFirstObject,
  normalizeRuntDate,
  strOrNull,
} from "./verifik-runt-document.helpers";

function normalizeSoatStatus(item: Record<string, unknown>): string | null {
  const raw = strOrNull(item.estado ?? item.status ?? item.estadoPoliza);
  if (raw) return raw.toUpperCase();
  if (typeof item.valid === "boolean") {
    return item.valid ? "VIGENTE" : "VENCIDO";
  }
  return null;
}

function normalizeRtmStatus(item: Record<string, unknown>): string | null {
  const raw = strOrNull(item.estado ?? item.status ?? item.estadoCertificado);
  if (raw) return raw.toUpperCase();
  const vigente = strOrNull(item.vigente)?.toUpperCase();
  if (vigente === "SI" || vigente === "SÍ" || vigente === "VIGENTE") {
    return "VIGENTE";
  }
  if (vigente === "NO") return "VENCIDA";
  if (vigente === "NO APLICA") return "NO_APLICA";
  if (typeof item.valid === "boolean") {
    return item.valid ? "VIGENTE" : "VENCIDA";
  }
  return null;
}

function extractStatusString(obj: unknown): string {
  if (typeof obj !== "object" || obj === null) return "";
  const rec = obj as Record<string, unknown>;
  const val =
    rec.estado ??
    rec.status ??
    rec.estadoPoliza ??
    rec.estadoCertificado ??
    rec.vigente;
  if (typeof val === "string") return val.trim().toUpperCase();
  if (typeof rec.valid === "boolean") return rec.valid ? "VIGENTE" : "VENCIDO";
  return "";
}

export function extractSoat(raw: unknown): VerifikSoatRecord | null {
  let item: Record<string, unknown> | null;
  if (Array.isArray(raw) && raw.length > 0) {
    const list: unknown[] = raw;
    const active = list.find((x) => {
      const status = extractStatusString(x);
      return (
        status === "VIGENTE" ||
        status === "ACTIVO" ||
        status === "ACTIVE" ||
        status === "SI"
      );
    });
    item =
      typeof active === "object" && active !== null
        ? (active as Record<string, unknown>)
        : extractFirstObject(raw);
  } else {
    item = extractFirstObject(raw);
  }
  if (!item) return null;

  return {
    status: normalizeSoatStatus(item),
    policyNumber: strOrNull(
      item.noPoliza ??
        item.numeroPoliza ??
        item.soatNumber ??
        item.policyNumber ??
        item.numero,
    ),
    insuranceCompany: strOrNull(
      item.entidadExpideSoat ??
        item.entidadAseguradora ??
        item.aseguradora ??
        item.insuranceCompany,
    ),
    startDate: normalizeRuntDate(
      item.fechaVigencia ??
        item.fechaVigenciaInicio ??
        item.coverageStartDate ??
        item.fechaInicio ??
        item.fechaExpedicion ??
        item.startDate,
    ),
    expiryDate: normalizeRuntDate(
      item.fechaVencimiento ??
        item.dueDate ??
        item.fechaVigenciaFin ??
        item.expiryDate,
    ),
  };
}

export function extractRtm(raw: unknown): VerifikRtmRecord | null {
  let item: Record<string, unknown> | null;
  if (Array.isArray(raw) && raw.length > 0) {
    const list: unknown[] = raw;
    const active = list.find((x) => {
      const status = extractStatusString(x);
      return (
        status === "VIGENTE" ||
        status === "ACTIVO" ||
        status === "APROBADA" ||
        status === "ACTIVE" ||
        status === "SI"
      );
    });
    item =
      typeof active === "object" && active !== null
        ? (active as Record<string, unknown>)
        : extractFirstObject(raw);
  } else {
    item = extractFirstObject(raw);
  }
  if (!item) return null;

  return {
    status: normalizeRtmStatus(item),
    certificateNumber: strOrNull(
      item.numeroCertificado ??
        item.nroCertificado ??
        item.reviewNumber ??
        item.certificateNumber ??
        item.control,
    ),
    cdaName: strOrNull(
      item.cdaExpide ??
        item.cda ??
        item.centroDiagnostico ??
        item.cdaName ??
        item.nombreCda,
    ),
    expeditionDate: normalizeRuntDate(
      item.fechaExpedicion ??
        item.fechaExpedicionCertificado ??
        item.expeditionDate,
    ),
    expiryDate: normalizeRuntDate(
      item.fechaVigencia ??
        item.fechaVigenciaFin ??
        item.fechaVencimiento ??
        item.dueDate ??
        item.expiryDate,
    ),
  };
}
