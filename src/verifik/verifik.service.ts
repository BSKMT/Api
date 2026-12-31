import { Injectable, Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import type { EnvironmentConfig } from "../config/config.interface";
import type {
  VerifikDriverLicenseRecord,
  VerifikFinesRecord,
  VerifikFullDiagnosticRecord,
  VerifikLookupResult,
  VerifikRuntLookupResult,
  VerifikRuntVehicleRecord,
  VerifikSinisterRecord,
  VerifikTaxesRecord,
  VerifikValuationRecord,
} from "./verifik.interfaces";
import { fetchVerifikIdentity } from "./verifik-client.helpers";
import {
  queryDriverLicense,
  verifyRuntVehicleByPlateLookup,
  verifyRuntVehicleLookup,
  verifyRuntVehicleOwnersLookup,
} from "./verifik-runt-queries.helpers";
import {
  queryVehicleFines,
  queryVehicleSinister,
  queryVehicleTaxes,
  queryVehicleValuation,
} from "./verifik-vehicle-queries.helpers";
import {
  executeFullVehicleDiagnostic,
  type DiagnosticQueryInput,
} from "./verifik-diagnostic-runner.helpers";

export {
  RUNT_NOT_FOUND_MESSAGE,
  RUNT_OWNER_DOC_REQUIRED_MESSAGE,
} from "./verifik-client.helpers";

export type {
  VerifikIdentityRecord,
  VerifikLookupResult,
  VerifikSoatRecord,
  VerifikRtmRecord,
  VerifikRuntVehicleRecord,
  VerifikRuntLookupResult,
  VerifikDocumentType,
  VerifikFinesRecord,
  VerifikTaxesRecord,
  VerifikValuationRecord,
  VerifikSinisterRecord,
  VerifikPicoYPlacaRecord,
  VerifikDriverLicenseRecord,
  VerifikFullDiagnosticRecord,
} from "./verifik.interfaces";

@Injectable()
export class VerifikService {
  private readonly logger = new Logger(VerifikService.name);

  constructor(
    private readonly configService: ConfigService<EnvironmentConfig>,
  ) {}

  isConfigured(): boolean {
    return Boolean(this.configService.get<string>("VERIFIK_API_TOKEN"));
  }

  async verifyCedula(documentNumber: string): Promise<VerifikLookupResult> {
    return fetchVerifikIdentity(
      this.configService,
      this.logger,
      "/v2/co/cedula",
      {
        documentType: "CC",
        documentNumber,
      },
    );
  }

  async verifyCe(
    documentNumber: string,
    expeditionDate: string,
  ): Promise<VerifikLookupResult> {
    return fetchVerifikIdentity(
      this.configService,
      this.logger,
      "/v2/co/foreigner-id/ce",
      {
        documentNumber,
        expeditionDate,
      },
    );
  }

  async verifyPpt(
    documentNumber: string,
    expeditionDate: string,
  ): Promise<VerifikLookupResult> {
    return fetchVerifikIdentity(
      this.configService,
      this.logger,
      "/v2/co/foreigner-id/ppt",
      {
        documentNumber,
        expeditionDate,
      },
    );
  }

  async verifyPep(
    documentNumber: string,
    expeditionDate: string,
  ): Promise<VerifikLookupResult> {
    return fetchVerifikIdentity(
      this.configService,
      this.logger,
      "/v2/co/foreigner-id/pep",
      {
        documentNumber,
        expeditionDate,
      },
    );
  }

  async verifyRuntVehicle(
    documentType: string,
    documentNumber: string,
    plate: string,
  ): Promise<VerifikRuntLookupResult> {
    return verifyRuntVehicleLookup(
      this.configService,
      this.logger,
      documentType,
      documentNumber,
      plate,
    );
  }

  async verifyRuntVehicleOwners(
    plate: string,
  ): Promise<VerifikRuntLookupResult> {
    return verifyRuntVehicleOwnersLookup(
      this.configService,
      this.logger,
      plate,
    );
  }

  async verifyRuntVehicleByPlate(
    plate: string,
  ): Promise<VerifikRuntLookupResult> {
    return verifyRuntVehicleByPlateLookup(
      this.configService,
      this.logger,
      plate,
    );
  }

  async getVehicleFines(plate: string): Promise<VerifikFinesRecord> {
    return queryVehicleFines(this.configService, this.logger, plate);
  }

  async getVehicleTaxes(
    plate: string,
    documentType?: string,
    documentNumber?: string,
  ): Promise<VerifikTaxesRecord> {
    return queryVehicleTaxes(
      this.configService,
      this.logger,
      plate,
      documentType,
      documentNumber,
    );
  }

  async getVehicleValuation(
    plate: string,
    options?: {
      documentType?: string;
      documentNumber?: string;
      vehicleYear?: number | null;
    },
  ): Promise<VerifikValuationRecord> {
    return queryVehicleValuation(
      this.configService,
      this.logger,
      plate,
      options,
    );
  }

  async getVehicleSinister(plate: string): Promise<VerifikSinisterRecord> {
    return queryVehicleSinister(this.configService, this.logger, plate);
  }

  async getDriverLicense(
    documentType: string,
    documentNumber: string,
    primerApellido?: string,
  ): Promise<VerifikDriverLicenseRecord> {
    return queryDriverLicense(
      this.configService,
      this.logger,
      documentType,
      documentNumber,
      primerApellido,
    );
  }

  async getFullVehicleDiagnostic(
    queryKeyOrOptions: DiagnosticQueryInput,
    userDocHolder?: string,
    userDocType?: string,
    existingFallback?: Partial<VerifikRuntVehicleRecord>,
    primerApellido?: string,
    driverDoc?: { documentType?: string; documentNumber?: string } | null,
  ): Promise<VerifikFullDiagnosticRecord> {
    return executeFullVehicleDiagnostic(
      {
        verifyRuntVehicle: (docType, docNum, plate) =>
          this.verifyRuntVehicle(docType, docNum, plate),
        verifyRuntVehicleByPlate: (plate) =>
          this.verifyRuntVehicleByPlate(plate),
        getVehicleFines: (plate) => this.getVehicleFines(plate),
        getVehicleTaxes: (plate, docType, docNum) =>
          this.getVehicleTaxes(plate, docType, docNum),
        getVehicleValuation: (plate, opts) =>
          this.getVehicleValuation(plate, opts),
        getVehicleSinister: (plate) => this.getVehicleSinister(plate),
        getDriverLicense: (docType, docNum, surname) =>
          this.getDriverLicense(docType, docNum, surname),
      },
      this.logger,
      {
        queryKeyOrOptions,
        userDocHolder,
        userDocType,
        existingFallback,
        primerApellido,
        driverDoc,
      },
    );
  }
}
