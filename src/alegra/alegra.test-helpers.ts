import type { ConfigService } from "@nestjs/config";
import type { EnvironmentConfig } from "../config/config.interface";
import type { KvCacheService } from "../kv/kv-cache.service";

export function createConfigMock(
  values: Partial<Record<keyof EnvironmentConfig, unknown>>,
): ConfigService<EnvironmentConfig> {
  return {
    get: jest.fn((key: keyof EnvironmentConfig) => values[key]),
  } as unknown as ConfigService<EnvironmentConfig>;
}

export function createKvMock(): KvCacheService {
  const store = new Map<string, unknown>();
  return {
    get: jest.fn((key: string) => Promise.resolve(store.get(key) ?? null)),
    set: jest.fn((key: string, val: unknown) => {
      store.set(key, val);
      return Promise.resolve();
    }),
    delete: jest.fn((key: string) => {
      store.delete(key);
      return Promise.resolve();
    }),
  } as unknown as KvCacheService;
}
