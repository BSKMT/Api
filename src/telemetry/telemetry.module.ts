import { Module } from "@nestjs/common";
import { MongooseModule } from "@nestjs/mongoose";
import { BirdModule } from "../bird/bird.module";
import { RiderTrip, RiderTripSchema } from "./schemas/rider-trip.schema";
import {
  RiderSavedPlace,
  RiderSavedPlaceSchema,
} from "./schemas/saved-place.schema";
import { ConvoyGroup, ConvoyGroupSchema } from "./schemas/convoy-group.schema";
import { TelemetryController } from "./telemetry.controller";
import { TelemetryService } from "./telemetry.service";

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: RiderTrip.name, schema: RiderTripSchema },
      { name: RiderSavedPlace.name, schema: RiderSavedPlaceSchema },
      { name: ConvoyGroup.name, schema: ConvoyGroupSchema },
    ]),
    BirdModule,
  ],
  controllers: [TelemetryController],
  providers: [TelemetryService],
  exports: [TelemetryService],
})
export class TelemetryModule {}
