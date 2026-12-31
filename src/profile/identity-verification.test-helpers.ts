import type { KvCacheService } from "../kv/kv-cache.service";

export interface MockIdentityUserDoc {
  _id: string;
  betterAuthId?: string;
  identityVerified: boolean;
  identityVerifiedAt: Date | null;
  identityVerification: Record<string, unknown> | null;
  profile: Record<string, Record<string, unknown>>;
  completedSections: string[];
  profileCompleted: boolean;
  markModified: (field: string) => void;
  save: () => Promise<void>;
}

export function makeMockIdentityUser(
  overrides: Partial<MockIdentityUserDoc> = {},
): MockIdentityUserDoc {
  return {
    _id: "507f1f77bcf86cd799439011",
    betterAuthId: "ba-user-1",
    identityVerified: false,
    identityVerifiedAt: null,
    identityVerification: null,
    profile: {
      "datos-personales": {
        tipoDocumento: "Cédula de Ciudadanía",
        numeroDocumento: "1020304050",
        primerNombre: "JUAN",
        primerApellido: "PEREZ",
      },
    },
    completedSections: [],
    profileCompleted: false,
    markModified: () => {},
    save: () => Promise.resolve(),
    ...overrides,
  };
}

export function makeIdentityKvCacheMock(deletedKeys: string[]): KvCacheService {
  return {
    isAvailable: () => true,
    get: () => Promise.resolve(null),
    set: () => Promise.resolve(),
    delete: (key: string) => {
      deletedKeys.push(key);
      return Promise.resolve();
    },
  } as unknown as KvCacheService;
}
