import { Module } from "@nestjs/common";
import { MongooseModule } from "@nestjs/mongoose";
import { MembershipExpirationService } from "./services/membership-expiration.service";
import { MembershipExpirationController } from "./membership-expiration.controller";
import { User, UserSchema } from "../users/schemas/user.schema";
import {
  MembershipTransaction,
  MembershipTransactionSchema,
} from "./schemas/membership-transaction.schema";
import { NotificationsModule } from "../notifications/notifications.module";

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: User.name, schema: UserSchema },
      { name: MembershipTransaction.name, schema: MembershipTransactionSchema },
    ]),
    NotificationsModule,
  ],
  controllers: [MembershipExpirationController],
  providers: [MembershipExpirationService],
  exports: [MembershipExpirationService],
})
export class MembershipExpirationModule {}
