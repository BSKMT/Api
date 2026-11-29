import type { Model } from "mongoose";
import type { BirdService } from "./bird.service";
import {
  BirdContactService,
  DEFAULT_BIRD_AUDIENCES,
} from "./bird-contact.service";
import { UserRole, UserSubrole } from "../users/schemas/user.schema";
import type { UserDocument } from "../users/schemas/user.schema";

describe("BirdContactService", () => {
  let service: BirdContactService;
  let mockBirdService: {
    isConfigured: jest.Mock;
    getClient: jest.Mock;
  };
  let mockUserModel: {
    findById: jest.Mock;
    findOne: jest.Mock;
    find: jest.Mock;
    updateOne: jest.Mock;
  };

  beforeEach(() => {
    mockBirdService = {
      isConfigured: jest.fn().mockReturnValue(true),
      getClient: jest.fn().mockResolvedValue({
        contacts: {
          batch: jest.fn().mockResolvedValue({
            data: [
              {
                contact_id: "con_test123",
                status: "created",
                entry: { email: "test@bskmt.com" },
              },
            ],
          }),
          delete: jest
            .fn()
            .mockResolvedValue({ deleted: true, id: "con_test123" }),
        },
        audiences: {
          removeContact: jest.fn().mockResolvedValue({}),
        },
      }),
    };

    mockUserModel = {
      findById: jest.fn(),
      findOne: jest.fn(),
      find: jest.fn(),
      updateOne: jest.fn().mockResolvedValue({ modifiedCount: 1 }),
    };

    service = new BirdContactService(
      mockBirdService as unknown as BirdService,
      mockUserModel as unknown as Model<UserDocument>,
    );
  });

  describe("normalizePhoneNumber", () => {
    it("debe normalizar números móviles colombianos de 10 dígitos a E.164", () => {
      expect(service.normalizePhoneNumber("3245413293")).toBe("+573245413293");
      expect(service.normalizePhoneNumber("300 123 4567")).toBe(
        "+573001234567",
      );
      expect(service.normalizePhoneNumber("310-987-6543")).toBe(
        "+573109876543",
      );
    });

    it("debe normalizar números que ya tienen prefijo 57 sin signo +", () => {
      expect(service.normalizePhoneNumber("573245413293")).toBe(
        "+573245413293",
      );
    });

    it("debe conservar números ya en formato E.164 válido", () => {
      expect(service.normalizePhoneNumber("+573245413293")).toBe(
        "+573245413293",
      );
      expect(service.normalizePhoneNumber("+13124495648")).toBe("+13124495648");
    });

    it("debe retornar null para valores vacíos, nulos o inválidos", () => {
      expect(service.normalizePhoneNumber(null)).toBeNull();
      expect(service.normalizePhoneNumber(undefined)).toBeNull();
      expect(service.normalizePhoneNumber("")).toBeNull();
      expect(service.normalizePhoneNumber("123")).toBeNull();
    });
  });

  describe("classifyUserAudiences", () => {
    it("debe clasificar a un usuario registrado regular en la audiencia de usuarios", () => {
      const classification = service.classifyUserAudiences({
        role: UserRole.USER,
        email: "rider@bskmt.com",
      });

      expect(classification.targetAudienceId).toBe(
        DEFAULT_BIRD_AUDIENCES.USERS,
      );
      expect(classification.isMember).toBe(false);
      expect(classification.customData.membership).toBe(false);
      expect(classification.customData.role).toBe("user");
    });

    it("debe clasificar a un miembro activo en la audiencia de miembros y removerlo de usuarios", () => {
      const classification = service.classifyUserAudiences({
        role: UserRole.MEMBER,
        membershipLevel: "Legend",
        membershipExpired: false,
        profile: {
          "membresia-ecosistema": {
            numeroMiembro: "9014126051",
          },
        },
      });

      expect(classification.targetAudienceId).toBe(
        DEFAULT_BIRD_AUDIENCES.MEMBERS,
      );
      expect(classification.removeAudienceIds).toContain(
        DEFAULT_BIRD_AUDIENCES.USERS,
      );
      expect(classification.isMember).toBe(true);
      expect(classification.customData.membership).toBe(true);
      expect(classification.customData.membership_level).toBe("Legend");
      expect(classification.customData.member_number).toBe("9014126051");
    });

    it("debe clasificar a colaboradores y gestores en la audiencia de empleados", () => {
      const classification = service.classifyUserAudiences({
        role: UserRole.GESTOR,
        subrol: UserSubrole.GESTOR_CAMPO,
        contractorInfo: {
          cedula: "1031165404",
          cargo: "Gestor de Campo",
        },
      });

      expect(classification.targetAudienceId).toBe(
        DEFAULT_BIRD_AUDIENCES.EMPLOYEES,
      );
      expect(classification.removeAudienceIds).toContain(
        DEFAULT_BIRD_AUDIENCES.USERS,
      );
      expect(classification.customData.role).toBe("gestor");
      expect(classification.customData.subrol).toBe(UserSubrole.GESTOR_CAMPO);
    });

    it("debe clasificar a administradores en la audiencia de administradores", () => {
      const classification = service.classifyUserAudiences({
        role: UserRole.ADMIN,
      });

      expect(classification.targetAudienceId).toBe(
        DEFAULT_BIRD_AUDIENCES.ADMINS,
      );
      expect(classification.removeAudienceIds).toContain(
        DEFAULT_BIRD_AUDIENCES.USERS,
      );
      expect(classification.customData.role).toBe("admin");
    });
  });

  describe("syncContact", () => {
    it("debe llamar a client.contacts.batch con los parámetros de CRM correctos", async () => {
      const result = await service.syncContact({
        email: "juan@bskmt.com",
        primerNombre: "Juan",
        primerApellido: "Perez",
        phone: "3001234567",
        role: UserRole.USER,
      });

      expect(result.success).toBe(true);
      expect(result.contactId).toBe("con_test123");
      expect(result.status).toBe("created");
    });

    it("debe manejar fallos de Bird sin arrojar excepciones", async () => {
      mockBirdService.getClient.mockRejectedValueOnce(
        new Error("Network timeout"),
      );

      const result = await service.syncContact({
        email: "juan@bskmt.com",
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain("Network timeout");
    });

    it("debe omitir correos sintéticos @inbound.bskmt.com para proteger la reputación", async () => {
      const result = await service.syncContact({
        email: "573001234567@inbound.bskmt.com",
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain("sintético");
    });

    it("debe remover audiencias obsoletas (incluyendo admins/empleados) al ejecutar syncUser", async () => {
      const mockClient = (await mockBirdService.getClient()) as {
        audiences: { removeContact: jest.Mock };
      };
      const userDoc = {
        _id: "507f1f77bcf86cd799439011",
        email: "revoked-admin@bskmt.com",
        role: UserRole.USER,
        membershipExpired: true,
      };

      const res = await service.syncUser(userDoc);

      expect(res.success).toBe(true);
      expect(mockClient.audiences.removeContact).toHaveBeenCalledWith(
        DEFAULT_BIRD_AUDIENCES.ADMINS,
        "con_test123",
      );
      expect(mockClient.audiences.removeContact).toHaveBeenCalledWith(
        DEFAULT_BIRD_AUDIENCES.EMPLOYEES,
        "con_test123",
      );
      expect(mockClient.audiences.removeContact).toHaveBeenCalledWith(
        DEFAULT_BIRD_AUDIENCES.MEMBERS,
        "con_test123",
      );
    });

    it("debe agrupar múltiples usuarios por audiencia en una sola llamada batch en syncAllUsers", async () => {
      const mockClient = {
        contacts: {
          batch: jest.fn().mockResolvedValue({
            data: [
              { contact_id: "con_1", status: "created", entry: {} },
              { contact_id: "con_2", status: "updated", entry: {} },
            ],
          }),
          delete: jest.fn(),
        },
        audiences: {
          removeContact: jest.fn().mockResolvedValue({}),
          removeContacts: jest.fn().mockResolvedValue({}),
        },
      };
      mockBirdService.getClient.mockResolvedValue(mockClient);
      mockUserModel.find.mockReturnValue({
        lean: jest.fn().mockResolvedValue([
          {
            _id: "507f1f77bcf86cd799439011",
            email: "u1@gmail.com",
            role: UserRole.USER,
          },
          {
            _id: "507f1f77bcf86cd799439012",
            email: "u2@gmail.com",
            role: UserRole.USER,
          },
        ]),
      });

      const summary = await service.syncAllUsers();

      expect(summary.total).toBe(2);
      expect(summary.synced).toBe(2);
      expect(summary.failed).toBe(0);
      expect(mockClient.contacts.batch).toHaveBeenCalledTimes(1);
      expect(mockClient.audiences.removeContacts).toHaveBeenCalled();
    });

    it("omite match_on para resolver por cualquier identificador y recupera conflictos de external_id y teléfono", async () => {
      const batchPayloads: Array<{
        match_on?: string;
        contacts: Array<{ phone_number?: string; external_id?: string }>;
      }> = [];
      const batchMock = jest.fn(
        (payload: {
          match_on?: string;
          contacts: Array<{ phone_number?: string; external_id?: string }>;
        }) => {
          batchPayloads.push(payload);
          if (batchPayloads.length === 1) {
            return Promise.resolve({
              data: [
                {
                  status: "failed",
                  entry: {
                    email: "nuevo@hotmail.com",
                    external_id: "6a7d2afcdfc9ac9b97c65f61",
                  },
                  error: {
                    code: "conflict",
                    message:
                      "A contact with this external_id already exists in this workspace.",
                    param: "external_id",
                    type: "invalid_request_error",
                  },
                },
              ],
            });
          }
          if (batchPayloads.length === 2) {
            return Promise.resolve({
              data: [
                {
                  status: "failed",
                  entry: {
                    email: "nuevo@hotmail.com",
                    external_id: "6a7d2afcdfc9ac9b97c65f61",
                  },
                  error: {
                    code: "conflict",
                    message:
                      "A contact with this phone_number already exists in this workspace.",
                    param: "phone_number",
                    type: "invalid_request_error",
                  },
                },
              ],
            });
          }
          return Promise.resolve({
            data: [
              {
                contact_id: "con_existing_ext",
                status: "updated",
                entry: {
                  email: "nuevo@hotmail.com",
                  external_id: "6a7d2afcdfc9ac9b97c65f61",
                },
              },
            ],
          });
        },
      );

      const mockClient = {
        contacts: {
          batch: batchMock,
          delete: jest.fn(),
        },
        audiences: {
          removeContact: jest.fn().mockResolvedValue({}),
        },
      };
      mockBirdService.getClient.mockResolvedValue(mockClient);

      const res = await service.syncContact({
        email: "nuevo@hotmail.com",
        primerNombre: "James",
        primerApellido: "Cespedes",
        phone: "3245413293",
        externalId: "6a7d2afcdfc9ac9b97c65f61",
        role: UserRole.MEMBER,
        membershipLevel: "Legend",
      });

      expect(res.success).toBe(true);
      expect(res.contactId).toBe("con_existing_ext");
      expect(res.status).toBe("updated");
      expect(batchMock).toHaveBeenCalledTimes(3);

      // 1st attempt omits match_on (multi-identifier match per Bird Contacts Batch API)
      expect(batchPayloads[0]).not.toHaveProperty("match_on");
      // 2nd attempt matches authoritatively on external_id
      expect(batchPayloads[1]).toMatchObject({
        match_on: "external_id",
      });
      // 3rd attempt preserves email/external_id while omitting conflicting phone_number
      const thirdCallPayload = batchPayloads[2];
      expect(thirdCallPayload?.match_on).toBe("external_id");
      expect(thirdCallPayload?.contacts[0]?.phone_number).toBeUndefined();
      expect(thirdCallPayload?.contacts[0]?.external_id).toBe(
        "6a7d2afcdfc9ac9b97c65f61",
      );
      expect(mockUserModel.updateOne).toHaveBeenCalledWith(
        {
          _id: "6a7d2afcdfc9ac9b97c65f61",
          birdContactId: { $ne: "con_existing_ext" },
        },
        { $set: { birdContactId: "con_existing_ext" } },
      );
    });
  });
});
