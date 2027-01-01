import { Module } from "@nestjs/common";
import { ConfigModule, ConfigService } from "@nestjs/config";
import { APP_GUARD } from "@nestjs/core";
import { MongooseModule } from "@nestjs/mongoose";
import { ScheduleModule } from "@nestjs/schedule";
import { ThrottlerModule } from "@nestjs/throttler";
import { AuthModule } from "./auth/auth.module";
import { SessionGuard } from "./auth/session.guard";
import { CloudflareThrottlerGuard } from "./common/guards/cloudflare-throttler.guard";
import { B2bModule } from "./b2b/b2b.module";
import { validateConfig } from "./config/config.validation";
import type { EnvironmentConfig } from "./config/config.interface";
import { ContactModule } from "./contact/contact.module";
import { EventsModule } from "./events/events.module";
import { KvModule } from "./kv/kv.module";
import { MembershipModule } from "./membership/membership.module";
import { MembershipExpirationModule } from "./membership/membership-expiration.module";
import { NotificationsModule } from "./notifications/notifications.module";
import { PanelModule } from "./panel/panel.module";
import { PaymentsModule } from "./payments/payments.module";
import { ProfileModule } from "./profile/profile.module";
import { UsersModule } from "./users/users.module";
import { ArphaModule } from "./arpha/arpha.module";
import { ShopModule } from "./shop/shop.module";
import { AdminModule } from "./admin/admin.module";
import { SettingsModule } from "./settings/settings.module";
import { BirdModule } from "./bird/bird.module";
import { AlegraModule } from "./alegra/alegra.module";
import { InventoryModule } from "./inventory/inventory.module";
import { GarageModule } from "./garage/garage.module";
import { GestionModule } from "./gestion/gestion.module";
import { AppController } from "./app.controller";
import { CloudinaryModule } from "./cloudinary/cloudinary.module";
import { ObserveModule, isObserveEnabled } from "./observe";
import { SecurityAuditModule } from "./common/audit/security-audit.module";
import { TicketsModule } from "./tickets/tickets.module";
import { MapboxModule } from "./mapbox/mapbox.module";
import { TelemetryModule } from "./telemetry/telemetry.module";
import { InsuranceModule } from "./insurance/insurance.module";
import { LogisticsModule } from "./logistics/logistics.module";

@Module({
  controllers: [AppController],
  imports: [
    ObserveModule.forRoot({
      enabled: isObserveEnabled(),
      appKey: process.env.OBSERVE_APP_KEY ?? "",
      appSecret: process.env.OBSERVE_APP_SECRET ?? "",
      serviceId: "bskmt-api",
      redaction: {
        enabled: true,
        keys: [
          "documentNumber",
          "documentType",
          "expeditionDate",
          "dateOfBirth",
          "fechaNacimiento",
          "numeroDocumento",
          "plate",
          "placa",
          "cedula",
          "phone",
          "phoneNumber",
          "celular",
          "email",
          "accountNumber",
          "x-apikey",
          "numeroIdentificacion",
          "chasis",
          "chassis",
          "motor",
          "engine",
          "numeroPoliza",
          "policyNumber",
          "platePreview",
          "numeroContrato",
          "detalleDireccion",
          "correoElectronico",
          "fechaExpedicionDocumento",
          "insuredDocumentExpeditionDate",
          "recipientPiiEncrypted",
          "shippingAddress",
          "shippingDestination",
          "street1",
          "postalCode",
          "postal_code",
          "client_secret",
        ],
        patterns: [
          /b[km]_(?:us1|eu1)_[A-Za-z0-9._-]+/g,
          /whsec_[A-Za-z0-9+/=_-]+/g,
        ],
      },
      http: {
        ignore: ["/health", "/robots.txt", "/.well-known/assetlinks.json"],
        capture: false,
      },
      outgoing: {
        http: {
          propagateTraceId: false,
          ignore: (url: string) =>
            url.includes("verifik.co") ||
            url.includes("verifik.app") ||
            url.includes("api.cloudflare.com") ||
            url.includes("labsura.com") ||
            url.includes("sura.co") ||
            url.includes("segurossura.com.co") ||
            url.includes("skydropx.com"),
        },
      },
    }),
    ConfigModule.forRoot({
      isGlobal: true,
      ignoreEnvFile: process.env.NODE_ENV === "production",
      validate: validateConfig,
    }),
    MongooseModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (configService: ConfigService<EnvironmentConfig>) => ({
        uri: configService.get<string>("MONGODB_URI", { infer: true })!,
      }),
    }),
    ScheduleModule.forRoot(),
    KvModule,
    ThrottlerModule.forRoot([
      {
        name: "default",
        ttl: 60000,
        limit: 120,
      },
      {
        name: "short",
        ttl: 1000,
        limit: 15,
      },
      {
        name: "medium",
        ttl: 10000,
        limit: 60,
      },
      {
        name: "long",
        ttl: 60000,
        limit: 240,
      },
    ]),
    AuthModule,
    UsersModule,
    ProfileModule,
    PanelModule,
    B2bModule,
    EventsModule,
    PaymentsModule,
    MembershipModule,
    MembershipExpirationModule,
    NotificationsModule,
    ArphaModule,
    ShopModule,
    AdminModule,
    SettingsModule,
    BirdModule,
    ContactModule,
    AlegraModule,
    InventoryModule,
    GarageModule,
    GestionModule,
    CloudinaryModule,
    SecurityAuditModule,
    TicketsModule,
    MapboxModule,
    TelemetryModule,
    InsuranceModule,
    LogisticsModule,
  ],
  providers: [
    {
      provide: APP_GUARD,
      useClass: CloudflareThrottlerGuard,
    },
    /**
     * M-12: SessionGuard runs as a global guard so any future controller
     * that forgets `@UseGuards(SessionGuard)` defaults to requiring a
     * valid session rather than defaulting open. Routes may opt out via
     * `@Public()` (webhooks, login endpoints, Vercel-cron endpoints).
     * The guard's canActivate already short-circuits on `@Public()`.
     */
    {
      provide: APP_GUARD,
      useClass: SessionGuard,
    },
  ],
})
export class AppModule {}
