import { BadRequestException, ForbiddenException } from "@nestjs/common";
import { hasSessionTokenCookie } from "./auth/better-auth-cookie.helper";
import {
  extractInboundEmailAuthenticated,
  extractInboundMessageFromWebhook,
} from "./bird/bird-webhook-extract.helpers";
import {
  broadcastUserConvoySos,
  updateUserConvoyPosition,
} from "./telemetry/telemetry-convoy-realtime.helper";
import { leaveUserConvoyGroup } from "./telemetry/telemetry-convoy-groups.helper";
import { CONVOY_INACTIVITY_TTL_MS } from "./telemetry/telemetry-convoy.helpers";
import { executeSyncMotorcycleFromProfile } from "./garage/garage-profile-sync.helpers";
import { executeCheckMotorcycleSimit } from "./garage/garage-simit-check.helpers";

describe("Security Audit 2026 Remediation — Auth, Bird, Telemetry & Garage", () => {
  describe("Auth cookie OWS parser alignment", () => {
    it("detects Better Auth session cookies even with OWS around = or leading spaces", () => {
      expect(
        hasSessionTokenCookie("  __Secure-better-auth.session_token = tok.sig"),
      ).toBe(true);
      expect(
        hasSessionTokenCookie("foo=1; better-auth.session_token= tok.sig"),
      ).toBe(true);
      expect(hasSessionTokenCookie("  better-auth.session_token =   ")).toBe(
        false,
      );
      expect(
        hasSessionTokenCookie("evil_better-auth.session_token = tok.sig"),
      ).toBe(false);
    });
  });

  describe("Bird inbound email DMARC alignment", () => {
    it("rejects unaligned SPF+DKIM pass when DMARC fails or is absent", () => {
      expect(
        extractInboundEmailAuthenticated({
          spf: "pass",
          dkim: "pass",
          dmarc: "fail",
        }),
      ).toBe(false);
      expect(
        extractInboundEmailAuthenticated({
          spf: "pass",
          dkim: "pass",
        }),
      ).toBe(false);
    });

    it("ignores untrusted raw headers.authentication-results strings", () => {
      expect(
        extractInboundEmailAuthenticated({
          headers: {
            "authentication-results": "mx.attacker.test; dmarc=pass spf=pass",
          },
        }),
      ).toBe(false);
    });

    it("accepts structured provider DMARC pass flags", () => {
      expect(extractInboundEmailAuthenticated({ dmarc: "pass" })).toBe(true);
      expect(extractInboundEmailAuthenticated({ dmarc_pass: true })).toBe(true);
      const extracted = extractInboundMessageFromWebhook({
        type: "email.received",
        data: {
          inbound_message_id: "inb_dmarc_ok",
          from: "member@bskmt.com",
          to: ["soporte@bskmt.com"],
          subject: "Soporte",
          auth: { dmarc: "pass" },
        },
      });
      expect(extracted?.emailAuthenticated).toBe(true);
    });
  });

  describe("Telemetry convoy expiry & anonymous mode preservation", () => {
    const expiredDate = new Date(
      Date.now() - CONVOY_INACTIVITY_TTL_MS - 60_000,
    );
    const actor = {
      userId: "u-1",
      betterAuthId: "ba-1",
      displayName: "Carlos Rider",
    };

    it("rejects position updates on expired convoys without refreshing lastActivityAt", async () => {
      const save = jest.fn().mockResolvedValue(undefined);
      const group = {
        code: "ABC123",
        isActive: true,
        lastActivityAt: expiredDate,
        members: [
          {
            userId: "u-1",
            displayName: "Carlos Rider",
            role: "leader",
            motorcycleName: "MT-09",
            isAnonymous: true,
          },
        ],
        livePositions: [],
        markModified: jest.fn(),
        save,
      };
      const publishToChannel = jest.fn();

      await expect(
        updateUserConvoyPosition(
          {
            convoyModel: {
              findOne: jest.fn().mockResolvedValue(group),
            } as never,
            birdRealtime: { publishToChannel } as never,
          },
          actor,
          "ABC123",
          { lat: 4.6, lng: -74.08 },
        ),
      ).rejects.toThrow(ForbiddenException);

      expect(group.isActive).toBe(false);
      expect(group.lastActivityAt).toBe(expiredDate);
      expect(save).toHaveBeenCalledTimes(1);
      expect(publishToChannel).not.toHaveBeenCalled();
    });

    it("preserves member.isAnonymous when dto.isAnonymous is omitted", async () => {
      const group = {
        code: "ABC123",
        isActive: true,
        lastActivityAt: new Date(),
        members: [
          {
            userId: "u-1",
            displayName: "Carlos Rider",
            role: "leader",
            motorcycleName: "MT-09",
            isAnonymous: true,
          },
        ],
        livePositions: [],
        markModified: jest.fn(),
        save: jest.fn().mockResolvedValue(undefined),
      };

      const res = await updateUserConvoyPosition(
        {
          convoyModel: { findOne: jest.fn().mockResolvedValue(group) } as never,
          birdRealtime: undefined,
        },
        actor,
        "ABC123",
        { lat: 4.6, lng: -74.08 },
      );

      expect(group.members[0].isAnonymous).toBe(true);
      expect(res.livePositions[0].displayName).toBe("Piloto Anónimo");
    });

    it("rejects SOS broadcast on expired convoys and avoids refreshing lastActivityAt on leave", async () => {
      const sosGroup = {
        code: "ABC123",
        isActive: true,
        lastActivityAt: expiredDate,
        members: [
          {
            userId: "u-1",
            displayName: "Carlos Rider",
            role: "leader",
            motorcycleName: "MT-09",
            isAnonymous: false,
          },
        ],
        livePositions: [],
        markModified: jest.fn(),
        save: jest.fn().mockResolvedValue(undefined),
      };
      const publishToChannel = jest.fn();

      await expect(
        broadcastUserConvoySos(
          {
            convoyModel: {
              findOne: jest.fn().mockResolvedValue(sosGroup),
            } as never,
            birdRealtime: { publishToChannel } as never,
            logger: { warn: jest.fn() } as never,
          },
          actor,
          "ABC123",
          { lat: 4.6, lng: -74.08 },
        ),
      ).rejects.toThrow(ForbiddenException);
      expect(publishToChannel).not.toHaveBeenCalled();

      const leaveGroup = {
        code: "ABC123",
        isActive: true,
        leaderUserId: "u-1",
        lastActivityAt: expiredDate,
        members: [
          { userId: "u-1", role: "leader" },
          { userId: "u-2", role: "rider" },
        ],
        livePositions: [],
        save: jest.fn().mockResolvedValue(undefined),
      };

      await leaveUserConvoyGroup(
        {
          convoyModel: {
            findOne: jest.fn().mockResolvedValue(leaveGroup),
          } as never,
          configService: { get: jest.fn().mockReturnValue("") } as never,
          logger: { warn: jest.fn() } as never,
          birdRealtime: { publishToChannel } as never,
        },
        "u-1",
        "ABC123",
      );

      expect(leaveGroup.isActive).toBe(false);
      expect(leaveGroup.lastActivityAt).toBe(expiredDate);
      expect(publishToChannel).not.toHaveBeenCalled();
    });
  });

  describe("Garage RUNT profile sync revocation & SIMIT gate", () => {
    it("revokes RUNT verification when profile sync mutates RUNT-authoritative fields", async () => {
      const moto = {
        userId: "u-1",
        plate: "ABC12D",
        brand: "Yamaha",
        modelLine: "MT-09",
        year: 2024,
        displacementCc: 890,
        color: "Negro",
        soatExpiryDate: new Date("2027-06-01T00:00:00.000Z"),
        rtmExpiryDate: new Date("2027-06-01T00:00:00.000Z"),
        runtDocumentHolder: "12345678",
        runtDocumentType: "CC",
        isRuntVerified: true,
        runtVerifiedAt: new Date("2026-01-01T00:00:00.000Z"),
        runtSoatStatus: "VIGENTE",
        runtRtmStatus: "VIGENTE",
        runtCdaName: "CDA Norte",
        save: jest.fn().mockResolvedValue(undefined),
      };

      await executeSyncMotorcycleFromProfile(
        { findOne: jest.fn().mockResolvedValue(moto) } as never,
        {
          findById: jest.fn().mockResolvedValue({
            membershipLevel: "Legend",
            membershipActive: true,
            profile: {
              motocicleta: {
                placaMoto: "ABC12D",
                marcaMoto: "Yamaha",
                lineaMoto: "MT-09",
                soatVigencia: "2026-01-05",
                verificadaRunt: "true",
              },
            },
          }),
        } as never,
        "u-1",
      );

      expect(moto.isRuntVerified).toBe(false);
      expect(moto.runtVerifiedAt).toBeNull();
      expect(moto.runtSoatStatus).toBeNull();
      expect(moto.save).toHaveBeenCalledTimes(1);
    });

    it("blocks paid SIMIT queries when motorcycle is not RUNT-verified", async () => {
      const getVehicleFines = jest.fn();
      await expect(
        executeCheckMotorcycleSimit(
          {
            motorcycleModel: {
              findOne: jest.fn().mockResolvedValue({
                _id: "m-1",
                userId: "u-1",
                plate: "XYZ99Z",
                isRuntVerified: false,
              }),
            } as never,
            usersService: {} as never,
            verifikService: {
              isConfigured: () => true,
              getVehicleFines,
            } as never,
            throttle: {
              kvCache: undefined,
              logger: { warn: jest.fn() } as never,
            } as never,
          },
          "u-1",
          "m-1",
        ),
      ).rejects.toThrow(BadRequestException);

      expect(getVehicleFines).not.toHaveBeenCalled();
    });
  });
});
