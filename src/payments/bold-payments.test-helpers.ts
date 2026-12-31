import * as crypto from "node:crypto";
import { Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import type { EnvironmentConfig } from "../config/config.interface";
import type { KvCacheService } from "../kv/kv-cache.service";

export function makeBoldConfigService(
  overrides: Record<string, string | undefined> = {},
): ConfigService<EnvironmentConfig> {
  const values: Record<string, string | undefined> = {
    BOLD_IDENTITY_KEY: "test_identity_key_123456",
    BOLD_PUBLIC_KEY: "test_public_key_123456",
    BOLD_SECRET_KEY: "test_secret_key_super_secret",
    BOLD_ENVIRONMENT: "production",
    NODE_ENV: "production",
    ...overrides,
  };
  return {
    get: jest.fn((key: string) => values[key]),
  } as unknown as ConfigService<EnvironmentConfig>;
}

export function signBoldBody(rawBody: Buffer, secretKey: string): string {
  return crypto
    .createHmac("sha256", secretKey)
    .update(rawBody.toString("base64"))
    .digest("hex");
}

export function makeBoldKvMock() {
  const store = new Map<string, unknown>();
  return {
    store,
    kvCache: {
      get: jest.fn((key: string) => Promise.resolve(store.get(key) ?? null)),
      set: jest.fn((key: string, val: unknown) => {
        store.set(key, val);
        return Promise.resolve();
      }),
      delete: jest.fn((key: string) => {
        store.delete(key);
        return Promise.resolve();
      }),
    } as unknown as KvCacheService,
  };
}

export function makeBoldLoggerMock(): Logger {
  return {
    log: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  } as unknown as Logger;
}
