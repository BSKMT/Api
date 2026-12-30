import { Global, Module } from "@nestjs/common";
import { MongooseModule } from "@nestjs/mongoose";
import {
  SkydropxIntegrationConfig,
  SkydropxIntegrationConfigSchema,
} from "./schemas/skydropx-integration-config.schema";
import { Shipment, ShipmentSchema } from "./schemas/shipment.schema";
import {
  ShippingQuotation,
  ShippingQuotationSchema,
} from "./schemas/shipping-quotation.schema";
import { Order, OrderSchema } from "../shop/schemas/order.schema";
import { Product, ProductSchema } from "../shop/schemas/product.schema";
import { Branch, BranchSchema } from "../inventory/schemas/branch.schema";
import { UsersModule } from "../users/users.module";
import { NotificationsModule } from "../notifications/notifications.module";
import { SkydropxHttpClient } from "./skydropx-http.client";
import { SkydropxConfigService } from "./skydropx-config.service";
import { LogisticsService } from "./logistics.service";
import { LogisticsMemberController } from "./controllers/logistics-member.controller";
import { GestionLogisticsController } from "./controllers/gestion-logistics.controller";
import { AdminLogisticsController } from "./controllers/admin-logistics.controller";
import { LogisticsWebhookController } from "./controllers/logistics-webhook.controller";

@Global()
@Module({
  imports: [
    MongooseModule.forFeature([
      {
        name: SkydropxIntegrationConfig.name,
        schema: SkydropxIntegrationConfigSchema,
      },
      { name: Shipment.name, schema: ShipmentSchema },
      { name: ShippingQuotation.name, schema: ShippingQuotationSchema },
      { name: Order.name, schema: OrderSchema },
      { name: Product.name, schema: ProductSchema },
      { name: Branch.name, schema: BranchSchema },
    ]),
    UsersModule,
    NotificationsModule,
  ],
  controllers: [
    LogisticsMemberController,
    GestionLogisticsController,
    AdminLogisticsController,
    LogisticsWebhookController,
  ],
  providers: [SkydropxHttpClient, SkydropxConfigService, LogisticsService],
  exports: [SkydropxHttpClient, SkydropxConfigService, LogisticsService],
})
export class LogisticsModule {}
