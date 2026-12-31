import {
  BirdContactService,
  DEFAULT_BIRD_AUDIENCES,
} from "./bird-contact.service";
import { UserRole } from "../users/schemas/user.schema";
import {
  createBirdContactTestHarness,
  type BirdContactTestHarness,
} from "./bird-contact.test-helpers";

describe("BirdContactService — sync, batch & conflict recovery", () => {
  let service: BirdContactService;
  let mockBirdService: BirdContactTestHarness["mockBirdService"];
  let mockUserModel: BirdContactTestHarness["mockUserModel"];

  beforeEach(() => {
    const harness = createBirdContactTestHarness();
    service = harness.service;
    mockBirdService = harness.mockBirdService;
    mockUserModel = harness.mockUserModel;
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
