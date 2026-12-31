import {
  Logger,
  ForbiddenException,
  type ExecutionContext,
} from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import type { Model } from "mongoose";
import {
  findAndValidateStandardUser,
  findAndValidateConsoleUser,
  findAndValidateFasciaUser,
  findAndValidateSuperAdminUser,
} from "./login-otp-portals.helper";
import { GestionGuard } from "../common/guards/gestion.guard";
import { SuperAdminGuard } from "../common/guards/superadmin.guard";
import type { UserDocument } from "../users/schemas/user.schema";

describe("Portal Login Anti-Enumeration & Session Isolation", () => {
  describe("Constant-time staff portal login candidate lookup (anti-enumeration)", () => {
    const mockUserModel = {
      findOne: jest.fn(() => ({ lean: jest.fn().mockResolvedValue(null) })),
    } as unknown as Model<UserDocument>;
    const logger = {
      log: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
    } as unknown as Logger;

    it("returns ineligible dummy candidate instead of throwing early when staff account does not exist", async () => {
      const fascia = await findAndValidateFasciaUser(
        mockUserModel,
        "unknown_staff",
        logger,
      );
      expect(fascia.isEligible).toBe(false);
      expect(fascia.authEmail).toContain("@invalid.bskmt.local");

      const consoleCandidate = await findAndValidateConsoleUser(
        mockUserModel,
        "nobody@bskmt.com",
        "unknown_admin",
        logger,
      );
      expect(consoleCandidate.isEligible).toBe(false);
      expect(consoleCandidate.authEmail).toContain("@invalid.bskmt.local");

      const superCandidate = await findAndValidateSuperAdminUser(
        mockUserModel,
        "nobody@bskmt.com",
        "unknown_super",
        logger,
      );
      expect(superCandidate.isEligible).toBe(false);
      expect(superCandidate.authEmail).toContain("@invalid.bskmt.local");
    });

    it("allows active staff/superadmin club members on standard portal while rejecting inactive or pending-deletion accounts", async () => {
      const makeModel = (doc: Record<string, unknown> | null) =>
        ({
          findOne: jest.fn(() => ({ lean: jest.fn().mockResolvedValue(doc) })),
        }) as unknown as Model<UserDocument>;

      const activeSuperadmin = await findAndValidateStandardUser(
        makeModel({
          email: "owner@hotmail.com",
          role: "superadmin",
          subrol: "gestor_campo_arpha",
          isActive: true,
          accountDeletionRequested: false,
        }),
        "owner@hotmail.com",
      );
      expect(activeSuperadmin.isEligible).toBe(true);
      expect(activeSuperadmin.authEmail).toBe("owner@hotmail.com");

      const inactiveStaff = await findAndValidateStandardUser(
        makeModel({
          email: "disabled@hotmail.com",
          role: "admin",
          isActive: false,
          accountDeletionRequested: false,
        }),
        "disabled@hotmail.com",
      );
      expect(inactiveStaff.isEligible).toBe(false);

      const deletingStaff = await findAndValidateStandardUser(
        makeModel({
          email: "deleting@hotmail.com",
          role: "gestor",
          isActive: true,
          accountDeletionRequested: true,
        }),
        "deleting@hotmail.com",
      );
      expect(deletingStaff.isEligible).toBe(false);
    });
  });

  describe("Portal-scoped session isolation (GestionGuard & SuperAdminGuard)", () => {
    const mkCtx = (user: Record<string, unknown>) =>
      ({
        getHandler: jest.fn(),
        getClass: jest.fn(),
        switchToHttp: () => ({
          getRequest: () => ({ method: "GET", user }),
        }),
      }) as unknown as ExecutionContext;

    it("rejects standard sessions in GestionGuard even for superadmin and allows fascia/console/superadmin sessions", () => {
      const reflector = new Reflector();
      jest.spyOn(reflector, "getAllAndOverride").mockReturnValue(undefined);
      const guard = new GestionGuard(reflector);

      expect(() =>
        guard.canActivate(
          mkCtx({ userId: "sa1", role: "superadmin", authPortal: "standard" }),
        ),
      ).toThrow(ForbiddenException);
      expect(() =>
        guard.canActivate(mkCtx({ userId: "sa1", role: "superadmin" })),
      ).toThrow(ForbiddenException);

      expect(
        guard.canActivate(
          mkCtx({ userId: "sa1", role: "superadmin", authPortal: "fascia" }),
        ),
      ).toBe(true);
      expect(
        guard.canActivate(
          mkCtx({ userId: "sa1", role: "superadmin", authPortal: "console" }),
        ),
      ).toBe(true);
      expect(
        guard.canActivate(
          mkCtx({
            userId: "sa1",
            role: "superadmin",
            authPortal: "superadmin",
          }),
        ),
      ).toBe(true);
    });

    it("restricts SuperAdminGuard strictly to superadmin role + 4FA authPortal (console/superadmin)", () => {
      const guard = new SuperAdminGuard();

      expect(() =>
        guard.canActivate(
          mkCtx({ userId: "sa1", role: "superadmin", authPortal: "standard" }),
        ),
      ).toThrow(ForbiddenException);
      expect(() =>
        guard.canActivate(
          mkCtx({ userId: "sa1", role: "superadmin", authPortal: "fascia" }),
        ),
      ).toThrow(ForbiddenException);
      expect(() =>
        guard.canActivate(mkCtx({ userId: "sa1", role: "superadmin" })),
      ).toThrow(ForbiddenException);
      expect(() =>
        guard.canActivate(
          mkCtx({ userId: "a1", role: "admin", authPortal: "superadmin" }),
        ),
      ).toThrow(ForbiddenException);

      expect(
        guard.canActivate(
          mkCtx({
            userId: "sa1",
            role: "superadmin",
            authPortal: "console",
          }),
        ),
      ).toBe(true);
      expect(
        guard.canActivate(
          mkCtx({
            userId: "sa1",
            role: "superadmin",
            authPortal: "superadmin",
          }),
        ),
      ).toBe(true);
    });
  });
});
