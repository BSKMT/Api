import type { ConfigService } from "@nestjs/config";
import type { EnvironmentConfig } from "../config/config.interface";

export type MockFetchCall = { url: string; init?: RequestInit };

export function makeConfigService(
  overrides: Record<string, unknown> = {},
): ConfigService<EnvironmentConfig> {
  const values: Record<string, unknown> = {
    VERIFIK_API_TOKEN: "eyJhbGciOiJIUzI1NiJ9.test.token",
    VERIFIK_API_URL: "https://api.verifik.co",
    VERIFIK_TIMEOUT_MS: 5000,
    ...overrides,
  };
  return {
    get: (key: string) => values[key],
  } as unknown as ConfigService<EnvironmentConfig>;
}

export function makeJsonResponse(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

export interface FetchMockController {
  readonly calls: MockFetchCall[];
  clearCalls: () => void;
  install: (
    handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
  ) => void;
  restore: () => void;
}

export function createFetchMockController(): FetchMockController {
  const originalFetch = globalThis.fetch;
  let calls: MockFetchCall[] = [];

  return {
    get calls() {
      return calls;
    },
    clearCalls() {
      calls = [];
    },
    install(handler) {
      const mockedFetch: typeof fetch = async (input, init) => {
        let url: string;
        if (typeof input === "string") {
          url = input;
        } else if (input instanceof URL) {
          url = input.toString();
        } else {
          url = input.url;
        }
        calls.push({ url, init });
        return handler(url, init);
      };
      globalThis.fetch = mockedFetch;
    },
    restore() {
      globalThis.fetch = originalFetch;
      calls = [];
    },
  };
}
