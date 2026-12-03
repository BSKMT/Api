import { Injectable, Logger, ConflictException } from "@nestjs/common";
import { InjectModel } from "@nestjs/mongoose";
import { Model } from "mongoose";
import { B2bContactDto } from "./dto/b2b-contact.dto";
import { B2bContact, B2bContactDocument } from "./schemas/b2b-contact.schema";
import { sanitizeForLog } from "../common/utils/log-redact.util";

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
}

@Injectable()
export class B2bService {
  private readonly logger = new Logger(B2bService.name);

  constructor(
    @InjectModel(B2bContact.name)
    private readonly b2bContactModel: Model<B2bContactDocument>,
  ) {}

  async createContact(dto: B2bContactDto): Promise<B2bContact> {
    // EVT-20: Prevent refillable submissions — check for recent identical entry
    const recentThreshold = new Date(Date.now() - 5 * 60 * 1000); // 5 minutes
    const normalizedCompanyName = dto.companyName.trim();
    const normalizedEmail = dto.email.trim().toLowerCase();
    const companyExactRegex = new RegExp(
      `^${escapeRegex(normalizedCompanyName)}$`,
      "i",
    );
    const recent = await this.b2bContactModel.findOne({
      email: normalizedEmail,
      companyName: companyExactRegex,
      createdAt: { $gte: recentThreshold },
    });
    if (recent) {
      throw new ConflictException(
        "Ya tenemos una propuesta reciente tuya. Te contactaremos pronto.",
      );
    }

    // A-15: Explicitly pick only allowed fields to prevent mass assignment
    const contact = new this.b2bContactModel({
      companyName: normalizedCompanyName,
      contactName: dto.contactName,
      email: normalizedEmail,
      interest: dto.interest,
      message: dto.message,
    });
    const saved = await contact.save();
    this.logger.log(
      `B2B contact received: ${sanitizeForLog(normalizedCompanyName)}`,
    );
    // M-5: Do not log user email in plaintext
    return saved;
  }
}
