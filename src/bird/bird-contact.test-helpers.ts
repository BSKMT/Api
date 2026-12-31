import type { Model } from "mongoose";
import type { BirdService } from "./bird.service";
import { BirdContactService } from "./bird-contact.service";
import type { UserDocument } from "../users/schemas/user.schema";

export interface BirdContactTestHarness {
  service: BirdContactService;
  mockBirdService: {
    isConfigured: jest.Mock;
    getClient: jest.Mock;
  };
  mockUserModel: {
    findById: jest.Mock;
    findOne: jest.Mock;
    find: jest.Mock;
    updateOne: jest.Mock;
  };
}

export function createBirdContactTestHarness(): BirdContactTestHarness {
  const mockBirdService = {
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

  const mockUserModel = {
    findById: jest.fn(),
    findOne: jest.fn(),
    find: jest.fn(),
    updateOne: jest.fn().mockResolvedValue({ modifiedCount: 1 }),
  };

  const service = new BirdContactService(
    mockBirdService as unknown as BirdService,
    mockUserModel as unknown as Model<UserDocument>,
  );

  return { service, mockBirdService, mockUserModel };
}
