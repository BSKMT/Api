import { createHmac, timingSafeEqual } from "node:crypto";

export interface ConvoyEdgeTokenPayload {
  code: string;
  uid: string;
  name: string;
  role: "leader" | "sweeper" | "rider";
  moto: string;
  exp: number;
}

const DEFAULT_TOKEN_TTL_SECONDS = 60 * 60; // 1 hour (re-mintable while riding)

function base64UrlEncode(input: string): string {
  return Buffer.from(input, "utf8").toString("base64url");
}

function base64UrlDecode(input: string): string {
  return Buffer.from(input, "base64url").toString("utf8");
}

/**
 * Mints an HMAC-SHA256 signed compact token (`<base64url(payload)>.<hexSig>`)
 * verified at Cloudflare Edge (`edge.bskmt.com/convoy/:code/ws`) by `ConvoyRoomDO`.
 */
export function signConvoyEdgeToken(
  payload: Omit<ConvoyEdgeTokenPayload, "exp">,
  secret: string,
  ttlSeconds = DEFAULT_TOKEN_TTL_SECONDS,
): { token: string; expiresAt: number } {
  const expiresAt = Math.floor(Date.now() / 1000) + ttlSeconds;
  const fullPayload: ConvoyEdgeTokenPayload = {
    ...payload,
    code: payload.code.toUpperCase().trim(),
    name:
      payload.name
        .replace(/[\r\n\t]+/g, " ")
        .trim()
        .slice(0, 60) || "Piloto BSK",
    moto:
      payload.moto
        .replace(/[\r\n\t]+/g, " ")
        .trim()
        .slice(0, 80) || "Motocicleta BSK",
    exp: expiresAt,
  };
  const encodedPayload = base64UrlEncode(JSON.stringify(fullPayload));
  const sig = createHmac("sha256", secret).update(encodedPayload).digest("hex");
  return {
    token: `${encodedPayload}.${sig}`,
    expiresAt: expiresAt * 1000,
  };
}

export function verifyConvoyEdgeToken(
  token: string,
  secret: string,
  nowSec = Math.floor(Date.now() / 1000),
): ConvoyEdgeTokenPayload | null {
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [encodedPayload, providedSig] = parts;
  if (!encodedPayload || !/^[0-9a-f]{64}$/i.test(providedSig)) return null;

  const expectedSig = createHmac("sha256", secret)
    .update(encodedPayload)
    .digest("hex");

  const a = Buffer.from(providedSig.toLowerCase(), "hex");
  const b = Buffer.from(expectedSig.toLowerCase(), "hex");
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return null;
  }

  try {
    const parsed = JSON.parse(
      base64UrlDecode(encodedPayload),
    ) as ConvoyEdgeTokenPayload;
    if (
      !parsed ||
      typeof parsed.code !== "string" ||
      typeof parsed.uid !== "string" ||
      typeof parsed.exp !== "number" ||
      parsed.exp < nowSec
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function decodeNextSignedDelta(
  encoded: string,
  startIndex: number,
): { delta: number; nextIndex: number } | null {
  let index = startIndex;
  let shift = 0;
  let result = 0;
  let byteVal: number;

  do {
    if (index >= encoded.length) return null;
    const codePoint = encoded.codePointAt(index++);
    if (codePoint === undefined) return null;
    byteVal = codePoint - 63;
    result |= (byteVal & 0x1f) << shift;
    shift += 5;
  } while (byteVal >= 0x20);

  const delta = (result & 1) === 0 ? result >> 1 : ~(result >> 1);
  return { delta, nextIndex: index };
}

function isValidGeoCoordinate(lat: number, lng: number): boolean {
  return (
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    lat >= -90 &&
    lat <= 90 &&
    lng >= -180 &&
    lng <= 180
  );
}

/**
 * Decodes Google precision-5 encoded polyline into GeoJSON `[lng, lat][]` coordinates
 * so MongoDB Atlas can index `2dsphere` routes cleanly.
 */
export function decodePolylineToLngLat(
  encoded: string,
  maxPoints = 500,
): [number, number][] {
  if (!encoded || typeof encoded !== "string") return [];
  const coords: [number, number][] = [];
  let index = 0;
  let lat = 0;
  let lng = 0;

  while (index < encoded.length && coords.length < maxPoints) {
    const latStep = decodeNextSignedDelta(encoded, index);
    if (!latStep) return coords;
    lat += latStep.delta;

    const lngStep = decodeNextSignedDelta(encoded, latStep.nextIndex);
    if (!lngStep) return coords;
    lng += lngStep.delta;
    index = lngStep.nextIndex;

    const finalLat = lat / 1e5;
    const finalLng = lng / 1e5;
    if (isValidGeoCoordinate(finalLat, finalLng)) {
      coords.push([finalLng, finalLat]);
    }
  }
  return coords;
}
