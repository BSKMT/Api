import { Global, Module } from "@nestjs/common";
import { MongooseModule } from "@nestjs/mongoose";
import { Branch, BranchSchema } from "./schemas/branch.schema";
import {
  InventoryMovement,
  InventoryMovementSchema,
} from "./schemas/inventory-movement.schema";
import {
  InventorySyncConfig,
  InventorySyncConfigSchema,
} from "./schemas/inventory-sync-config.schema";
import { Product, ProductSchema } from "../shop/schemas/product.schema";
import { Order, OrderSchema } from "../shop/schemas/order.schema";
import { Event, EventSchema } from "../events/schemas/event.schema";
import {
  EventRegistration,
  EventRegistrationSchema,
} from "../events/schemas/event-registration.schema";
import { Course, CourseSchema } from "../events/schemas/course.schema";
import {
  CourseEnrollment,
  CourseEnrollmentSchema,
} from "../events/schemas/course-enrollment.schema";
import { KvModule } from "../kv/kv.module";
import { InventoryBranchesService } from "./inventory-branches.service";
import { InventoryOperationsService } from "./inventory-operations.service";
import { InventorySyncService } from "./inventory-sync.service";
import { BranchesController } from "./controllers/branches.controller";
import { AdminBranchesController } from "./controllers/admin-branches.controller";
import { AdminInventoryController } from "./controllers/admin-inventory.controller";
import { GestionInventoryController } from "./controllers/gestion-inventory.controller";
import { InventoryCronController } from "./controllers/inventory-cron.controller";

@Global()
@Module({
  imports: [
    MongooseModule.forFeature([
      { name: Branch.name, schema: BranchSchema },
      { name: InventoryMovement.name, schema: InventoryMovementSchema },
      { name: InventorySyncConfig.name, schema: InventorySyncConfigSchema },
      { name: Product.name, schema: ProductSchema },
      { name: Order.name, schema: OrderSchema },
      { name: Event.name, schema: EventSchema },
      { name: EventRegistration.name, schema: EventRegistrationSchema },
      { name: Course.name, schema: CourseSchema },
      { name: CourseEnrollment.name, schema: CourseEnrollmentSchema },
    ]),
    KvModule,
  ],
  controllers: [
    BranchesController,
    AdminBranchesController,
    AdminInventoryController,
    GestionInventoryController,
    InventoryCronController,
  ],
  providers: [
    InventoryBranchesService,
    InventoryOperationsService,
    InventorySyncService,
  ],
  exports: [
    InventoryBranchesService,
    InventoryOperationsService,
    InventorySyncService,
  ],
})
export class InventoryModule {}
