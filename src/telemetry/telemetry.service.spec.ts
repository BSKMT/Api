import { createHmac } from "node:crypto";
import {
  computeRiderGamification,
  computeWeeklyStreaks,
} from "./telemetry-gamification.helper";
import {
  decodePolylineToLngLat,
  signConvoyEdgeToken,
  verifyConvoyEdgeToken,
} from "./telemetry-token.helper";
import {
  generateHighEntropyConvoyCode,
  toPublicConvoyMember,
  toPublicConvoyPosition,
} from "./telemetry.service";
import { TripTransportMode } from "./schemas/rider-trip.schema";
import {
  assertChannelAuthorized,
  extractConvoyChannelCode,
} from "../bird/bird-realtime-auth.helpers";

describe("Telemetry Gamification, Polyline & Convoy Edge Token", () => {
  it("computes XP, levels, streaks, and 16 tiered badges only from MOTORCYCLE trips", () => {
    const nowMs = Date.UTC(2026, 11, 17, 15, 0, 0);
    const oneWeekMs = 7 * 86_400_000;

    const result = computeRiderGamification({
      nowMs,
      savedPlacesCount: 3,
      convoyGroupsJoinedCount: 2,
      convoyGroupsLedCount: 1,
      trips: [
        {
          transportMode: TripTransportMode.MOTORCYCLE,
          distanceMeters: 120_000,
          durationSeconds: 7200,
          movingDurationSeconds: 6000,
          maxLeanAngleDeg: 38,
          elevationGainMeters: 1400,
          smoothnessScore: 92,
          startTimeMillis: nowMs - oneWeekMs,
          isAutoDetected: true,
          posterUrl: "https://res.cloudinary.com/bskmt/poster1.png",
        },
        {
          transportMode: TripTransportMode.MOTORCYCLE,
          distanceMeters: 45_000,
          durationSeconds: 3600,
          movingDurationSeconds: 3000,
          maxLeanAngleDeg: 28,
          elevationGainMeters: 350,
          smoothnessScore: 90,
          startTimeMillis: nowMs,
          isAutoDetected: true,
          posterUrl: null,
        },
        // Non-motorcycle trip must NOT count toward motorcycle mileage or streaks
        {
          transportMode: TripTransportMode.CAR,
          distanceMeters: 500_000,
          durationSeconds: 18000,
          movingDurationSeconds: 16000,
          maxLeanAngleDeg: 0,
          elevationGainMeters: 500,
          smoothnessScore: 95,
          startTimeMillis: nowMs - 2 * oneWeekMs,
          isAutoDetected: true,
          posterUrl: null,
        },
      ],
    });

    expect(result.totalMotoDistanceKm).toBe(165);
    expect(result.totalMotoRides).toBe(2);
    expect(result.currentStreakWeeks).toBe(2);
    expect(result.longestStreakWeeks).toBe(2);
    expect(result.badges).toHaveLength(16);

    const mileage = result.badges.find((b) => b.id === "mileage");
    expect(mileage?.tier).toBe("BRONZE");

    const apex = result.badges.find((b) => b.id === "apex_hunter");
    expect(apex?.tier).toBe("SILVER");

    const climber = result.badges.find((b) => b.id === "climber");
    expect(climber?.tier).toBe("BRONZE");

    const streak = result.badges.find((b) => b.id === "streak");
    expect(streak?.tier).toBe("BRONZE");

    const handsFree = result.badges.find((b) => b.id === "hands_free");
    expect(handsFree?.tier).toBe("BRONZE");

    const convoyLeader = result.badges.find((b) => b.id === "convoy_leader");
    expect(convoyLeader?.tier).toBe("BRONZE");

    expect(result.xp).toBeGreaterThan(1000);
    expect(result.level).toBeGreaterThanOrEqual(3);
  });

  it("resets current streak when last ride was older than previous week", () => {
    const nowMs = Date.UTC(2026, 11, 17, 15, 0, 0);
    const oneWeekMs = 7 * 86_400_000;
    const streaks = computeWeeklyStreaks(
      [nowMs - 5 * oneWeekMs, nowMs - 4 * oneWeekMs],
      nowMs,
    );
    expect(streaks.longestStreakWeeks).toBe(2);
    expect(streaks.currentStreakWeeks).toBe(0);
  });

  it("signs and verifies domain-separated Convoy Edge tokens and fails closed on mismatch/tamper", () => {
    const secret = "test-edge-secret-32-chars-minimum";
    const { token } = signConvoyEdgeToken(
      {
        code: "bsk-7k9p-m4r2",
        uid: "65f1a2b3c4d5e6f708090a0b",
        name: "Carlos BSK",
        role: "leader",
        moto: "Yamaha MT-09",
        anon: true,
      },
      secret,
      300,
    );

    const verified = verifyConvoyEdgeToken(
      token,
      secret,
      Math.floor(Date.now() / 1000),
      "BSK-7K9P-M4R2",
    );
    expect(verified).not.toBeNull();
    expect(verified?.code).toBe("BSK-7K9P-M4R2");
    expect(verified?.role).toBe("leader");
    expect(verified?.anon).toBe(true);

    // SEC-11: Mismatched expectedCode fails closed
    expect(
      verifyConvoyEdgeToken(
        token,
        secret,
        Math.floor(Date.now() / 1000),
        "BSK-OTHER-CODE",
      ),
    ).toBeNull();

    // SEC-11: Raw undomain-separated signature with the same secret MUST NOT verify
    const [encodedPayload] = token.split(".");
    const rawSig = createHmac("sha256", secret)
      .update(encodedPayload)
      .digest("hex");
    expect(
      verifyConvoyEdgeToken(`${encodedPayload}.${rawSig}`, secret),
    ).toBeNull();

    // Short secret fails closed
    expect(() =>
      signConvoyEdgeToken(
        {
          code: "BSK-7K9P-M4R2",
          uid: "uid",
          name: "A",
          role: "rider",
          moto: "Moto",
        },
        "short-secret",
      ),
    ).toThrow();

    // Wrong secret fails closed
    expect(
      verifyConvoyEdgeToken(token, "another-wrong-secret-32-chars-min"),
    ).toBeNull();

    // Expired timestamp fails closed
    expect(
      verifyConvoyEdgeToken(token, secret, Math.floor(Date.now() / 1000) + 600),
    ).toBeNull();
  });

  it("decodes Google precision-5 polyline into [lng, lat] GeoJSON pairs", () => {
    // Classic polyline encoding for (38.5, -120.2), (40.7, -120.95), (43.252, -126.453)
    const coords = decodePolylineToLngLat("_p~iF~ps|U_ulLnnqC_mqNvxq`@");
    expect(coords).toHaveLength(3);
    expect(coords[0][1]).toBeCloseTo(38.5, 4);
    expect(coords[0][0]).toBeCloseTo(-120.2, 4);
    expect(coords[2][1]).toBeCloseTo(43.252, 3);
    expect(coords[2][0]).toBeCloseTo(-126.453, 3);
  });

  it("SEC-03: rejects convoy Bird channels from public assertChannelAuthorized and extracts canonical convoy codes", () => {
    expect(() =>
      assertChannelAuthorized("presence-convoy-BSK-7K9P-M4R2", "ba_user_1"),
    ).toThrow();
    expect(() =>
      assertChannelAuthorized("private-convoy-BSK-7K9P-M4R2", "ba_user_1"),
    ).toThrow();
    expect(() =>
      assertChannelAuthorized("private-unknown-channel", "ba_user_1"),
    ).toThrow();

    expect(extractConvoyChannelCode("presence-convoy-BSK-7K9P-M4R2")).toBe(
      "BSK-7K9P-M4R2",
    );
    expect(extractConvoyChannelCode("private-convoy-BSK-7K9P-M4R2")).toBeNull();
    expect(extractConvoyChannelCode("presence-convoy-lowercase")).toBeNull();
  });

  it("SEC-06 & SEC-07: generates 40-bit convoy codes, strips peer PII, and redacts anonymous GPS", () => {
    const code = generateHighEntropyConvoyCode();
    expect(code).toMatch(/^BSK-[A-Z0-9]{4}-[A-Z0-9]{4}$/);

    const member = {
      userId: "user_a",
      betterAuthId: "ba_secret_internal_id",
      displayName: "Ana Rider",
      role: "leader" as const,
      motorcycleName: "BMW R1250GS",
      plate: "SBQ88F",
      joinedAt: new Date("2026-12-18T12:00:00Z"),
      pinned: true,
      isAnonymous: false,
    };

    const peerView = toPublicConvoyMember(member, "user_b");
    expect("betterAuthId" in peerView).toBe(false);
    expect(peerView.plate).toBeNull();
    expect(peerView.pinned).toBe(false);
    expect(peerView.displayName).toBe("Ana Rider");

    const selfView = toPublicConvoyMember(member, "user_a");
    expect(selfView.plate).toBe("SBQ88F");
    expect(selfView.pinned).toBe(true);

    const anonPeerView = toPublicConvoyMember(
      { ...member, isAnonymous: true },
      "user_b",
    );
    expect(anonPeerView.displayName).toBe("Piloto Anónimo");
    expect(anonPeerView.motorcycleName).toBe("Motocicleta");

    const redactedPos = toPublicConvoyPosition({
      userId: "user_a",
      displayName: "Ana Rider",
      role: "leader",
      motorcycleName: "BMW R1250GS",
      lat: 4.711,
      lng: -74.0721,
      speedKmh: 92,
      bearing: 180,
      leanAngleDeg: 25,
      isTalking: false,
      isSos: false,
      isAnonymous: true,
      updatedAt: new Date(),
    });
    expect(redactedPos.displayName).toBe("Piloto Anónimo");
    expect(redactedPos.motorcycleName).toBe("Motocicleta");
    expect(redactedPos.lat).toBe(0);
    expect(redactedPos.lng).toBe(0);
    expect(redactedPos.speedKmh).toBe(0);
  });
});
