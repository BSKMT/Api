import { Logger } from "@nestjs/common";
import type { Db } from "mongodb";
import { createBetterAuthHooks } from "./better-auth-hooks";
import {
  isAdminOrSuperAdmin,
  isStaffUser,
} from "../cloudinary/cloudinary.utils";
import {
  canBypassSerializedToken,
  isStaffRole,
} from "../profile/public-profile-access.helpers";
import { buildPrivilegedSection } from "../profile/public-profile-privileged.helpers";
import type { BetterAuthSession } from "./better-auth.types";

describe("Better Auth Database Hooks & AuthPortal Isolation", () => {
  class MockApiError extends Error {
    constructor(
      public readonly status: string,
      public readonly body?: { message?: string },
    ) {
      super(body?.message ?? status);
    }
  }

  it("throws structured APIError(BAD_REQUEST) for disallowed email domains", () => {
    const mockDb = {
      collection: jest.fn(),
    } as unknown as Db;
    const logger = {
      log: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
    } as unknown as Logger;

    const hooks = createBetterAuthHooks(
      mockDb,
      logger,
      undefined,
      MockApiError,
    );

    expect(() =>
      hooks.user.create.before({
        id: "u1",
        email: "pilot@disposable-mail.xyz",
        emailVerified: false,
        name: "Pilot",
        createdAt: new Date(),
        updatedAt: new Date(),
      }),
    ).toThrow(MockApiError);
  });

  it("marks non-staff /sign-in/email sessions otpPending=true atomically and aborts staff passkey sessions", async () => {
    const findOne = jest
      .fn()
      .mockResolvedValueOnce({ role: "member", subrol: null })
      .mockResolvedValueOnce({ role: "admin", subrol: null });

    const mockDb = {
      collection: jest.fn(() => ({ findOne })),
    } as unknown as Db;
    const logger = {
      log: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
    } as unknown as Logger;

    const hooks = createBetterAuthHooks(mockDb, logger);
    const baseSession: BetterAuthSession = {
      id: "s1",
      token: "tok1",
      expiresAt: new Date(),
      createdAt: new Date(),
      updatedAt: new Date(),
      userId: "ba1",
    };

    const memberResult = await hooks.session.create.before(baseSession, {
      path: "/sign-in/email",
    });
    expect(memberResult).toEqual({
      data: expect.objectContaining({
        otpPending: true,
      }) as BetterAuthSession,
    });

    const staffPasskeyResult = await hooks.session.create.before(baseSession, {
      path: "/passkey/verify-authentication",
    });
    expect(staffPasskeyResult).toBe(false);
  });

  it("throws structured FORBIDDEN APIError for staff on any /passkey/* session creation while allowing standard member passkeys", async () => {
    const findOne = jest
      .fn()
      .mockResolvedValueOnce({ role: "superadmin", subrol: null })
      .mockResolvedValueOnce({ role: "gestor", subrol: "gestor_eventos" })
      .mockResolvedValueOnce({ role: "user", subrol: null });

    const mockDb = {
      collection: jest.fn(() => ({ findOne })),
    } as unknown as Db;
    const logger = {
      log: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
    } as unknown as Logger;

    const hooks = createBetterAuthHooks(
      mockDb,
      logger,
      undefined,
      MockApiError,
    );
    const baseSession: BetterAuthSession = {
      id: "s2",
      token: "tok2",
      expiresAt: new Date(),
      createdAt: new Date(),
      updatedAt: new Date(),
      userId: "ba2",
    };

    await expect(
      hooks.session.create.before(baseSession, {
        path: "/passkey/verify-authentication",
      }),
    ).rejects.toThrow(MockApiError);

    await expect(
      hooks.session.create.before(baseSession, {
        path: "/passkey/verify-registration",
      }),
    ).rejects.toThrow(MockApiError);

    const standardMemberPasskey = await hooks.session.create.before(
      baseSession,
      {
        path: "/passkey/verify-authentication",
      },
    );
    expect(standardMemberPasskey).toEqual({
      data: expect.objectContaining({
        authPortal: "standard",
      }) as BetterAuthSession,
    });
  });

  it("enforces fail-closed authPortal isolation on Cloudinary and Public Profile staff privileges (PR.AA-01/PR.AA-02)", () => {
    expect(isStaffUser("superadmin", null, "standard")).toBe(false);
    expect(isStaffUser("superadmin", null, undefined)).toBe(false);
    expect(isStaffUser("gestor", "gestor_eventos", "fascia")).toBe(true);
    expect(isAdminOrSuperAdmin("superadmin", "standard")).toBe(false);
    expect(isAdminOrSuperAdmin("superadmin", "fascia")).toBe(false);
    expect(isAdminOrSuperAdmin("superadmin", "console")).toBe(true);
    expect(isAdminOrSuperAdmin("superadmin", "superadmin")).toBe(true);

    const standardSuperadmin = {
      userId: "sa1",
      email: "sa@bskmt.com",
      role: "superadmin",
      subrol: null,
      betterAuthId: "ba-sa1",
      authPortal: "standard",
    };
    expect(isStaffRole(standardSuperadmin)).toBe(false);
    expect(canBypassSerializedToken(standardSuperadmin)).toBe(false);
    expect(
      buildPrivilegedSection(
        { email: "member@gmail.com" },
        standardSuperadmin,
        true,
      ),
    ).toBeNull();

    const consoleSuperadmin = {
      ...standardSuperadmin,
      authPortal: "console",
    };
    expect(isStaffRole(consoleSuperadmin)).toBe(true);
    expect(canBypassSerializedToken(consoleSuperadmin)).toBe(true);
    expect(
      buildPrivilegedSection(
        { email: "member@gmail.com" },
        consoleSuperadmin,
        true,
      )?.scope,
    ).toBe("superadmin");

    const fasciaSuperadmin = {
      ...standardSuperadmin,
      authPortal: "fascia",
    };
    expect(isStaffRole(fasciaSuperadmin)).toBe(true);
    expect(canBypassSerializedToken(fasciaSuperadmin)).toBe(false);
    expect(
      buildPrivilegedSection(
        { email: "member@gmail.com" },
        fasciaSuperadmin,
        false,
      ),
    ).toBeNull();
    const fasciaFieldSection = buildPrivilegedSection(
      { email: "member@gmail.com" },
      fasciaSuperadmin,
      true,
    );
    expect(fasciaFieldSection).not.toBeNull();
    expect(fasciaFieldSection?.scope).toBe("admin");
    expect(fasciaFieldSection?.roleLabel).toContain("Modo Fascia 3FA");
    expect(fasciaFieldSection?.data).not.toHaveProperty("contactoYResidencia");
    expect(fasciaFieldSection?.data).not.toHaveProperty("documentacionLegal");

    const fasciaAdminEmpty = {
      userId: "a0",
      role: "admin",
      subrol: null,
      adminPermissions: [],
      authPortal: "fascia",
    };
    expect(
      buildPrivilegedSection(
        { email: "member@gmail.com" },
        fasciaAdminEmpty,
        true,
      ),
    ).toBeNull();

    const fasciaAdminEvents = {
      ...fasciaAdminEmpty,
      adminPermissions: ["events"],
    };
    expect(
      buildPrivilegedSection(
        { email: "member@gmail.com" },
        fasciaAdminEvents,
        true,
      )?.roleLabel,
    ).toContain("Modo Fascia 3FA");
  });
});
