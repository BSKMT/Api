import { Module } from "@nestjs/common";
import { MongooseModule } from "@nestjs/mongoose";
import { UsersModule } from "../users/users.module";
import { NotificationsModule } from "../notifications/notifications.module";
import {
  GarageMotorcycle,
  GarageMotorcycleSchema,
} from "../garage/schemas/garage-motorcycle.schema";
import {
  SuraIntegrationConfig,
  SuraIntegrationConfigSchema,
} from "./schemas/sura-integration-config.schema";
import { SuraQuote, SuraQuoteSchema } from "./schemas/sura-quote.schema";
import {
  SuraQuoteQuota,
  SuraQuoteQuotaSchema,
} from "./schemas/sura-quote-quota.schema";
import {
  SuraPolicyIssuance,
  SuraPolicyIssuanceSchema,
} from "./schemas/sura-policy-issuance.schema";
import { SuraHttpClient } from "./sura-http.client";
import { SuraConfigService } from "./sura-config.service";
import { SuraQuoteService } from "./sura-quote.service";
import { SuraIssuanceService } from "./sura-issuance.service";
import { InsuranceMemberController } from "./controllers/insurance-member.controller";
import { GestionInsuranceController } from "./controllers/gestion-insurance.controller";
import { AdminInsuranceController } from "./controllers/admin-insurance.controller";
import { InsuranceInternalController } from "./controllers/insurance-internal.controller";

@Module({
  imports: [
    MongooseModule.forFeature([
      {
        name: SuraIntegrationConfig.name,
        schema: SuraIntegrationConfigSchema,
      },
      { name: SuraQuote.name, schema: SuraQuoteSchema },
      { name: SuraQuoteQuota.name, schema: SuraQuoteQuotaSchema },
      { name: SuraPolicyIssuance.name, schema: SuraPolicyIssuanceSchema },
      { name: GarageMotorcycle.name, schema: GarageMotorcycleSchema },
    ]),
    UsersModule,
    NotificationsModule,
  ],
  controllers: [
    InsuranceMemberController,
    GestionInsuranceController,
    AdminInsuranceController,
    InsuranceInternalController,
  ],
  providers: [
    SuraHttpClient,
    SuraConfigService,
    SuraQuoteService,
    SuraIssuanceService,
  ],
  exports: [SuraConfigService, SuraQuoteService, SuraIssuanceService],
})
export class InsuranceModule {}
