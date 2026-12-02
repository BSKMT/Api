const FORBIDDEN_QUERY_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_SANITIZE_DEPTH = 10;

/**
 * Recursively strip MongoDB operator keys (starting with $) and prototype-pollution keys
 * from objects and nested arrays. Fails closed beyond MAX_SANITIZE_DEPTH.
 * Prevents NoSQL operator injection via qs-parsed query parameters.
 */
function sanitizeValue(value: unknown, depth: number): unknown {
  if (depth > MAX_SANITIZE_DEPTH) return undefined;
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) {
    return value
      .map((item) => sanitizeValue(item, depth + 1))
      .filter((item) => item !== undefined);
  }
  if (typeof value === "object") {
    return sanitizeQuery(value as Record<string, unknown>, depth + 1);
  }
  return value;
}

export function sanitizeQuery<T extends Record<string, unknown>>(
  obj: T,
  depth = 0,
): T {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    return obj;
  }
  if (depth > MAX_SANITIZE_DEPTH) {
    return {} as T;
  }

  const cleaned: Record<string, unknown> = Object.create(null) as Record<
    string,
    unknown
  >;
  for (const [key, value] of Object.entries(obj)) {
    if (key.startsWith("$") || FORBIDDEN_QUERY_KEYS.has(key)) continue;
    const sanitized = sanitizeValue(value, depth + 1);
    if (sanitized !== undefined) {
      cleaned[key] = sanitized;
    }
  }
  return { ...cleaned } as T;
}

/** Ensure a query parameter is a plain string (not an injected object). */
export function ensureString(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  return undefined;
}
