export const USER_ADDITIONAL_FIELDS = {
  role: {
    type: "string",
    defaultValue: "user",
    input: false,
    required: false,
  },
  username: {
    type: "string",
    defaultValue: "",
    input: false,
    required: false,
  },
  primerNombre: {
    type: "string",
    defaultValue: "",
    input: true,
    required: false,
  },
  segundoNombre: {
    type: "string",
    defaultValue: "",
    input: true,
    required: false,
  },
  primerApellido: {
    type: "string",
    defaultValue: "",
    input: true,
    required: false,
  },
  segundoApellido: {
    type: "string",
    defaultValue: "",
    input: true,
    required: false,
  },
  country: {
    type: "string",
    defaultValue: "",
    input: true,
    required: false,
  },
  birthDate: {
    type: "string",
    defaultValue: "",
    input: true,
    required: false,
  },
} as const;

export const SESSION_ADDITIONAL_FIELDS = {
  otpPending: {
    type: "boolean",
    defaultValue: false,
    input: false,
    required: false,
  },
  authPortal: {
    type: "string",
    defaultValue: "standard",
    input: false,
    required: false,
  },
} as const;

/**
 * Identificador de paquete y URL oficial en Google Play Store de la app móvil BSKMT.
 */
export const ANDROID_APP_PACKAGE_NAME = "com.bskmt.app";
export const ANDROID_APP_PLAY_STORE_URL =
  "https://play.google.com/store/apps/details?id=com.bskmt.app";

/**
 * Huellas digitales SHA-256 de los certificados oficiales de `com.bskmt.app`
 * publicados en `/.well-known/assetlinks.json`:
 * - Clave clásica de Firma de aplicaciones de Google Play (producción).
 * - Clave criptográfica poscuántica de Firma de aplicaciones de Google Play (producción).
 * - Clave de subida (`upload keystore`) para builds release firmados localmente.
 */
export const ANDROID_PLAY_CLASSICAL_SHA256 =
  "09:F1:10:17:3A:56:09:DC:51:4D:DE:FF:BA:25:E8:EC:09:EC:7D:2B:5C:3D:37:32:33:E9:9E:20:06:CC:B2:1C";
export const ANDROID_PLAY_POST_QUANTUM_SHA256 =
  "E0:C6:53:D5:13:A9:05:9C:14:73:9C:3D:5E:B6:49:AB:49:CA:59:6D:F1:E4:2F:87:28:65:6E:C0:08:34:11:DF";
export const ANDROID_UPLOAD_KEYSTORE_SHA256 =
  "A7:FE:3D:5A:C0:0E:13:5A:61:B2:D9:87:EF:54:B1:AF:E8:13:74:D8:69:9B:34:FB:71:8B:CB:DB:91:7F:C3:3C";
export const ANDROID_PLAY_INTERNAL_SHARING_SHA256 =
  "6C:5B:04:23:A9:AF:80:37:25:04:F3:D8:E1:69:4F:99:E8:E2:4B:1C:F6:63:DB:E6:D3:18:F3:93:64:E4:04:D8";
export const ANDROID_DEBUG_KEYSTORE_SHA256 =
  "5D:88:48:70:09:20:85:33:3F:28:1A:1A:0E:F2:27:47:E1:AA:73:D2:EA:B5:60:4C:2F:5D:7D:0C:B0:51:05:4B";

export const ANDROID_APP_CERT_FINGERPRINTS = [
  ANDROID_PLAY_CLASSICAL_SHA256,
  ANDROID_PLAY_POST_QUANTUM_SHA256,
  ANDROID_UPLOAD_KEYSTORE_SHA256,
  ANDROID_PLAY_INTERNAL_SHARING_SHA256,
] as const;

/**
 * Orígenes WebAuthn (`android:apk-key-hash:<base64url(SHA-256)>`) derivados de los
 * certificados de firma de `com.bskmt.app` publicados en `/.well-known/assetlinks.json`.
 */
export const ANDROID_APP_PASSKEY_ORIGIN =
  "android:apk-key-hash:CfEQFzpWCdxRTd7_uiXo7AnsfStcPTcyM-meIAbMshw";
export const ANDROID_PLAY_POST_QUANTUM_PASSKEY_ORIGIN =
  "android:apk-key-hash:4MZT1ROpBZwUc5w9XrZJq0nKWW3x5C-HKGVuwAg0Ed8";
export const ANDROID_UPLOAD_PASSKEY_ORIGIN =
  "android:apk-key-hash:p_49WsAOE1phstmH71Sxr-gTdNhpmzT7cYvL25F_wzw";
export const ANDROID_PLAY_INTERNAL_SHARING_PASSKEY_ORIGIN =
  "android:apk-key-hash:bFsEI6mvgDclBPPY4WlPmejiSxz2Y9vm0xjzk2TkBNg";
export const ANDROID_DEBUG_PASSKEY_ORIGIN =
  "android:apk-key-hash:XYhIcAkghTM_KBoaDvInR-Gqc9LqtWBML119DLBRBUs";

export const ANDROID_APP_PASSKEY_ORIGINS = [
  ANDROID_APP_PASSKEY_ORIGIN,
  ANDROID_PLAY_POST_QUANTUM_PASSKEY_ORIGIN,
  ANDROID_UPLOAD_PASSKEY_ORIGIN,
  ANDROID_PLAY_INTERNAL_SHARING_PASSKEY_ORIGIN,
] as const;

const ANDROID_ORIGIN_REGEX = /^android:apk-key-hash:[A-Za-z0-9_-]{43}$/;
const SHA256_FINGERPRINT_REGEX = /^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/;

function parseExtraAssetLinksFingerprints(): string[] {
  const raw = process.env.ASSETLINKS_EXTRA_SHA256?.trim();
  if (!raw) return [];
  const fingerprints: string[] = [];
  for (const entry of raw.split(",")) {
    const normalized = entry.trim().toUpperCase();
    if (SHA256_FINGERPRINT_REGEX.test(normalized)) {
      fingerprints.push(normalized);
    }
  }
  return fingerprints;
}

export function getAndroidAssetLinksFingerprints(): string[] {
  const isProduction = process.env.NODE_ENV === "production";
  const fingerprints: string[] = [
    ...ANDROID_APP_CERT_FINGERPRINTS,
    ...parseExtraAssetLinksFingerprints(),
  ];
  if (!isProduction) {
    fingerprints.push(ANDROID_DEBUG_KEYSTORE_SHA256);
  }
  return Array.from(new Set(fingerprints));
}

function isAllowedExtraWebOrigin(parsed: URL, isProduction: boolean): boolean {
  if (parsed.protocol === "https:") {
    return (
      !isProduction ||
      (parsed.hostname !== "localhost" && parsed.hostname !== "127.0.0.1")
    );
  }
  return (
    !isProduction &&
    parsed.protocol === "http:" &&
    (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1")
  );
}

function normalizeExtraPasskeyOrigin(
  entry: string,
  isProduction: boolean,
): string | null {
  const trimmed = entry.trim();
  if (!trimmed) return null;
  if (ANDROID_ORIGIN_REGEX.test(trimmed)) {
    return trimmed;
  }
  try {
    const parsed = new URL(trimmed);
    return isAllowedExtraWebOrigin(parsed, isProduction) ? parsed.origin : null;
  } catch {
    return null;
  }
}

function parseExtraPasskeyOrigins(isProduction: boolean): string[] {
  const raw = process.env.PASSKEY_EXTRA_ORIGINS?.trim();
  if (!raw) return [];
  const origins: string[] = [];
  for (const entry of raw.split(",")) {
    const normalized = normalizeExtraPasskeyOrigin(entry, isProduction);
    if (normalized) {
      origins.push(normalized);
    }
  }
  return origins;
}

export function getTrustedOrigins(): string[] {
  const productionOrigins = [
    "https://bskmt.com",
    "https://www.bskmt.com",
    "https://dash.bskmt.com",
    "https://console.bskmt.com",
    "https://panel.bskmt.com",
    "https://super.bskmt.com",
  ];
  if (process.env.NODE_ENV === "production") {
    return productionOrigins;
  }
  return [
    ...productionOrigins,
    "http://localhost:3000",
    "http://localhost:4321",
    "http://localhost:4322",
    "http://localhost:4323",
    "http://localhost:4324",
    "http://localhost:4325",
  ];
}

export function getPasskeyOrigins(): string[] {
  const isProduction = process.env.NODE_ENV === "production";
  const baseOrigins: string[] = [
    ...getTrustedOrigins(),
    ...ANDROID_APP_PASSKEY_ORIGINS,
    ...(isProduction ? [] : [ANDROID_DEBUG_PASSKEY_ORIGIN]),
    ...parseExtraPasskeyOrigins(isProduction),
  ];
  return Array.from(new Set(baseOrigins));
}
