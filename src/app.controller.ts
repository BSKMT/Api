import { Controller, Get, Header, Res } from "@nestjs/common";
import { InjectConnection } from "@nestjs/mongoose";
import { Connection } from "mongoose";
import { ConfigService } from "@nestjs/config";
import { SkipThrottle, Throttle } from "@nestjs/throttler";
import type { Response } from "express";
import { Public } from "./common/decorators";
import { issueCsrfCookie } from "./common/csrf/csrf-cookie.helper";
import {
  ANDROID_APP_PACKAGE_NAME,
  getAndroidAssetLinksFingerprints,
} from "./auth/better-auth-config.helpers";
import type { EnvironmentConfig } from "./config/config.interface";

@Controller()
export class AppController {
  constructor(
    @InjectConnection() private readonly connection: Connection,
    private readonly configService: ConfigService<EnvironmentConfig>,
  ) {}

  @Public()
  @Get("robots.txt")
  @Header("Content-Type", "text/plain")
  getRobots() {
    return "User-agent: *\nDisallow: /\n";
  }

  @Public()
  @Get()
  getRoot() {
    return {
      status: "ok",
      name: "BSKMT API",
      timestamp: new Date().toISOString(),
    };
  }

  @Public()
  @Get("api")
  getApiRoot() {
    return this.getRoot();
  }

  /**
   * Genera un token CSRF criptográfico y establece la cookie Double-Submit (NIST CSF 2.0 PR.PS-06).
   */
  @Public()
  @Get("csrf-token")
  getCsrfToken(@Res({ passthrough: true }) res: Response) {
    const token = issueCsrfCookie(
      res,
      this.configService.get<string>("CSRF_SECRET", { infer: true }),
      this.configService.get<string>("BETTER_AUTH_SECRET", { infer: true }),
    );

    return { csrfToken: token };
  }

  @Public()
  @Throttle({
    default: { ttl: 60000, limit: 60 },
    short: { ttl: 1000, limit: 10 },
    medium: { ttl: 10000, limit: 30 },
    long: { ttl: 60000, limit: 60 },
  })
  @Get("health")
  getHealth() {
    // Mongoose readyState: 0 = disconnected, 1 = connected, 2 = connecting, 3 = disconnecting
    const isDbConnected = Number(this.connection?.readyState) === 1;
    return {
      status: isDbConnected ? "ok" : "degraded",
      name: "BSKMT API",
      timestamp: new Date().toISOString(),
      database: isDbConnected ? "connected" : "disconnected",
    };
  }

  @Public()
  @SkipThrottle()
  @Get(".well-known/assetlinks.json")
  @Header("Content-Type", "application/json; charset=utf-8")
  @Header("Access-Control-Allow-Origin", "*")
  @Header("Cross-Origin-Resource-Policy", "cross-origin")
  @Header("Cache-Control", "public, max-age=3600, must-revalidate")
  getAssetLinks() {
    return [
      {
        relation: [
          "delegate_permission/common.handle_all_urls",
          "delegate_permission/common.get_login_creds",
        ],
        target: {
          namespace: "android_app",
          package_name: ANDROID_APP_PACKAGE_NAME,
          sha256_cert_fingerprints: getAndroidAssetLinksFingerprints(),
        },
      },
    ];
  }
}
