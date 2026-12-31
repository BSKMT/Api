import type { GarageMotorcycleDocument } from "./schemas/garage-motorcycle.schema";
import type {
  VerifikFullDiagnosticRecord,
  VerifikRuntVehicleRecord,
} from "../verifik/verifik.interfaces";
import { normalizeRuntDocumentType } from "../verifik/verifik-runt.helpers";

export function syncRuntSoat(
  moto: GarageMotorcycleDocument,
  soat: VerifikRuntVehicleRecord["soat"],
  updatedFields: string[],
  discrepancies: string[],
): void {
  if (soat?.expiryDate) {
    const newDate = new Date(soat.expiryDate);
    if (!Number.isNaN(newDate.getTime())) {
      if (
        moto.soatExpiryDate &&
        moto.soatExpiryDate.toISOString().slice(0, 10) !==
          newDate.toISOString().slice(0, 10)
      ) {
        discrepancies.push(
          `Fecha SOAT previa (${moto.soatExpiryDate.toISOString().slice(0, 10)}) actualizada con RUNT (${newDate.toISOString().slice(0, 10)})`,
        );
      }
      moto.soatExpiryDate = newDate;
      updatedFields.push("soatExpiryDate");
    }
  }
  if (soat?.insuranceCompany) {
    moto.insuranceCompany = soat.insuranceCompany;
    updatedFields.push("insuranceCompany");
  }
  if (soat?.policyNumber) {
    moto.policyNumber = soat.policyNumber;
    updatedFields.push("policyNumber");
  }
  if (soat?.status) {
    moto.runtSoatStatus = soat.status;
  } else if (soat === null) {
    moto.runtSoatStatus = null;
  }
}

export function syncRuntRtm(
  moto: GarageMotorcycleDocument,
  rtm: VerifikRuntVehicleRecord["rtm"],
  updatedFields: string[],
  discrepancies: string[],
): void {
  if (rtm?.expiryDate) {
    const newDate = new Date(rtm.expiryDate);
    if (!Number.isNaN(newDate.getTime())) {
      if (
        moto.rtmExpiryDate &&
        moto.rtmExpiryDate.toISOString().slice(0, 10) !==
          newDate.toISOString().slice(0, 10)
      ) {
        discrepancies.push(
          `Fecha RTM previa (${moto.rtmExpiryDate.toISOString().slice(0, 10)}) actualizada con RUNT (${newDate.toISOString().slice(0, 10)})`,
        );
      }
      moto.rtmExpiryDate = newDate;
      updatedFields.push("rtmExpiryDate");
    }
  }
  if (rtm?.cdaName) {
    moto.runtCdaName = rtm.cdaName;
    updatedFields.push("runtCdaName");
  }
  if (rtm?.status) {
    moto.runtRtmStatus = rtm.status;
  } else if (rtm === null) {
    moto.runtRtmStatus = null;
  }
}

export function applyRuntSync(
  moto: GarageMotorcycleDocument,
  runtRecord: VerifikRuntVehicleRecord,
  documentNumber: string,
  runtDocumentMatched: boolean,
  documentType?: string,
): { updatedFields: string[]; discrepancies: string[] } {
  const updatedFields: string[] = [];
  const discrepancies: string[] = [];

  syncRuntSoat(moto, runtRecord.soat, updatedFields, discrepancies);
  syncRuntRtm(moto, runtRecord.rtm, updatedFields, discrepancies);

  if (!moto.vinOrEngineNumber && runtRecord.vinOrChassis) {
    moto.vinOrEngineNumber = runtRecord.vinOrChassis;
    updatedFields.push("vinOrEngineNumber");
  }
  if (
    runtRecord.vinOrChassis &&
    moto.chassisNumber !== runtRecord.vinOrChassis
  ) {
    moto.chassisNumber = runtRecord.vinOrChassis;
    updatedFields.push("chassisNumber");
  }
  if (
    runtRecord.engineNumber &&
    moto.engineNumber !== runtRecord.engineNumber
  ) {
    moto.engineNumber = runtRecord.engineNumber;
    updatedFields.push("engineNumber");
  }
  if (
    (!moto.displacementCc || moto.displacementCc === 250) &&
    runtRecord.displacementCc
  ) {
    moto.displacementCc = runtRecord.displacementCc;
    updatedFields.push("displacementCc");
  }

  // H-03: Only mark motorcycle as RUNT verified when document+plate matched (never plate-only).
  if (runtDocumentMatched) {
    moto.isRuntVerified = true;
    moto.runtVerifiedAt = new Date();
    if (documentNumber) {
      moto.runtDocumentHolder = documentNumber;
    }
    if (documentType) {
      moto.runtDocumentType = normalizeRuntDocumentType(documentType);
    }
  }

  return { updatedFields, discrepancies };
}

export function buildVerifikExistingFallback(
  moto: GarageMotorcycleDocument,
): Partial<VerifikRuntVehicleRecord> {
  return {
    plate: moto.plate,
    brand: moto.brand,
    modelLine: moto.modelLine,
    year: moto.year,
    displacementCc: moto.displacementCc,
    color: moto.color,
    vinOrChassis: moto.vinOrEngineNumber,
    classType: moto.motorcycleType,
    soat: moto.soatExpiryDate
      ? {
          status: moto.runtSoatStatus ?? null,
          policyNumber: moto.policyNumber || null,
          insuranceCompany: moto.insuranceCompany || null,
          startDate: null,
          expiryDate: moto.soatExpiryDate.toISOString().slice(0, 10),
        }
      : null,
    rtm: moto.rtmExpiryDate
      ? {
          status: moto.runtRtmStatus ?? null,
          certificateNumber: null,
          cdaName: moto.runtCdaName || null,
          expeditionDate: null,
          expiryDate: moto.rtmExpiryDate.toISOString().slice(0, 10),
        }
      : null,
  };
}

function applyDiagnosticLicenseExpiry(
  moto: GarageMotorcycleDocument,
  license?: { status?: string | null; expiryDate?: string | null } | null,
): void {
  if (!license) return;
  if (license.status === "NO_REGISTRA") {
    moto.licenseExpiryDate = null;
    return;
  }
  if (license.status === "DESCONOCIDO" || !license.expiryDate) {
    return;
  }
  const parsedLicExpiry = new Date(license.expiryDate);
  if (!Number.isNaN(parsedLicExpiry.getTime())) {
    moto.licenseExpiryDate = parsedLicExpiry;
  }
}

export function applyVerifikDiagnosticFields(
  moto: GarageMotorcycleDocument,
  diagnostic: VerifikFullDiagnosticRecord,
): void {
  moto.fasecoldaCode = diagnostic.valuation.fasecoldaCode ?? moto.fasecoldaCode;
  moto.fasecoldaValue =
    diagnostic.valuation.fasecoldaValue ?? moto.fasecoldaValue;
  moto.sibgaValuation =
    diagnostic.valuation.sibgaValuation ?? moto.sibgaValuation;
  if (diagnostic.valuation.details) {
    moto.valuationDetails = diagnostic.valuation.details as unknown as Record<
      string,
      unknown
    >;
  }
  if (diagnostic.fines.status !== "DESCONOCIDO") {
    moto.finesCount = diagnostic.fines.totalFines;
    moto.finesTotalAmount = diagnostic.fines.totalAmount;
    moto.finesStatus = diagnostic.fines.status ?? null;
    moto.finesLastCheckedAt = new Date(diagnostic.fines.lastCheckedAt);
    moto.finesDetails = diagnostic.fines.fines as unknown as Record<
      string,
      unknown
    >[];
  } else if (!moto.finesStatus) {
    moto.finesStatus = "DESCONOCIDO";
  }
  if (diagnostic.taxes.status !== "DESCONOCIDO") {
    moto.taxesStatus = diagnostic.taxes.status;
    moto.taxesPendingYears = diagnostic.taxes.pendingYears;
  } else if (!moto.taxesStatus) {
    moto.taxesStatus = "DESCONOCIDO";
  }
  if (diagnostic.sinister.status !== "DESCONOCIDO") {
    moto.sinisterCount = diagnostic.sinister.sinisterCount;
    moto.sinisterStatus = diagnostic.sinister.status;
    moto.sinisterDetails = diagnostic.sinister.records;
  } else if (!moto.sinisterStatus) {
    moto.sinisterStatus = "DESCONOCIDO";
  }
  applyDiagnosticLicenseExpiry(moto, diagnostic.license);
  moto.picoYPlacaRestrictedToday = diagnostic.picoYPlaca.hasRestrictionToday;
  moto.fullDiagnosticLastSyncedAt = new Date();
}
