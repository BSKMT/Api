import type { Model } from "mongoose";
import { GarageService } from "../garage/garage.service";
import type { GarageMotorcycleDocument } from "../garage/schemas/garage-motorcycle.schema";
import type { VerifikService } from "../verifik/verifik.service";
import type { KvCacheService } from "../kv/kv-cache.service";
import type { UsersService } from "../users/users.service";

export const sampleRuntRecord = {
  plate: "SBQ88F",
  brand: "HONDA",
  modelLine: "CB160F",
  year: 2022,
  displacementCc: 162,
  color: "NEGRO",
  serviceType: "PARTICULAR",
  classType: "MOTOCICLETA",
  engineNumber: "ENG123",
  vinOrChassis: "VIN123",
  soat: {
    status: "VIGENTE",
    policyNumber: "POL1",
    insuranceCompany: "SURA",
    startDate: "2026-05-22",
    expiryDate: "2027-05-22",
  },
  rtm: {
    status: "VIGENTE",
    certificateNumber: "RTM1",
    cdaName: "CDA NORTE",
    expeditionDate: "2026-06-05",
    expiryDate: "2027-06-05",
  },
  verifikId: "vfk-moto-1",
};

export function buildProfileGarageService(options: {
  user: Record<string, unknown>;
  verifik: Partial<VerifikService>;
}) {
  let savedMotoProfile: Record<string, unknown> | null = null;
  let savedGarageMoto: Record<string, unknown> | null = null;

  class FakeMotoModel {
    [key: string]: unknown;
    constructor(init: Record<string, unknown>) {
      Object.assign(this, init);
    }
    save() {
      savedGarageMoto = { ...this };
      return Promise.resolve(this);
    }
    static updateMany() {
      return Promise.resolve({ modifiedCount: 0 });
    }
    static findOne() {
      return Promise.resolve(null);
    }
  }

  const usersService = {
    findById: () => Promise.resolve(options.user),
    saveProfileMotorcycleSection: (
      _uid: string,
      motoProfile: Record<string, unknown>,
    ) => {
      savedMotoProfile = motoProfile;
      return Promise.resolve({
        profile: {
          ...(options.user.profile as Record<string, unknown>),
          motocicleta: motoProfile,
        },
        completedSections: ["datos-personales", "motocicleta"],
        profileCompleted: false,
      });
    },
  } as unknown as UsersService;

  const kvCache = {
    isAvailable: () => false,
  } as unknown as KvCacheService;

  const service = new GarageService(
    FakeMotoModel as unknown as Model<GarageMotorcycleDocument>,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    usersService,
    options.verifik as VerifikService,
    kvCache,
  );

  return {
    service,
    getSavedMotoProfile: () => savedMotoProfile,
    getSavedGarageMoto: () => savedGarageMoto,
  };
}
