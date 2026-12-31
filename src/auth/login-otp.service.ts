import { Injectable, Logger, UnauthorizedException } from "@nestjs/common";
import { InjectModel } from "@nestjs/mongoose";
import { Model } from "mongoose";
import { LoginOtp, LoginOtpDocument } from "./schemas/login-otp.schema";
import { User, UserDocument } from "../users/schemas/user.schema";
import { BirdVerifyService } from "../bird-verify/bird-verify.service";
import { deriveSessionEncryptionKey } from "./login-otp-crypto.helper";
import { revokeEncryptedOtpSession } from "./login-otp-check.helper";
import {
  authenticateAndExtractSession,
  executeDispatchOtpAndSave,
  revokeBetterAuthSessionByCookies,
} from "./login-otp-session.helper";
import {
  findAndValidateStandardUser,
  findAndValidateFasciaUser,
  findAndValidateConsoleUser,
  findAndValidateSuperAdminUser,
  executeVerifyOtp,
} from "./login-otp-portals.helper";
import { executeResendOtp } from "./login-otp-resend.helper";
import { verifyTurnstileToken } from "../common/utils/turnstile.util";
import { maskEmail } from "../common/utils/log-redact.util";
import type { AuthPortal } from "./better-auth.types";

@Injectable()
export class LoginOtpService {
  private readonly logger = new Logger(LoginOtpService.name);
  private readonly EMAIL_INITIATE_WINDOW_MS = 5 * 60 * 1000;
  private readonly EMAIL_INITIATE_MAX = 3;
  private readonly sessionEncKey: Buffer;
  private static readonly GENERIC_AUTH_ERROR =
    "Credenciales inválidas. Verifica tu correo y contraseña.";

  constructor(
    @InjectModel(LoginOtp.name)
    private readonly otpModel: Model<LoginOtpDocument>,
    @InjectModel(User.name)
    private readonly userModel: Model<UserDocument>,
    private readonly birdVerifyService: BirdVerifyService,
  ) {
    const secret = process.env.BETTER_AUTH_SECRET;
    if (!secret) {
      throw new Error(
        "BETTER_AUTH_SECRET environment variable is required for session encryption",
      );
    }
    this.sessionEncKey = deriveSessionEncryptionKey(secret);
  }

  private async authenticateAndDispatch(params: {
    authEmail: string;
    targetEmail: string;
    password: string;
    remember?: boolean;
    clientIp?: string;
    userAgent?: string;
    errorMessage?: string;
    isEligible?: boolean;
    authPortal?: AuthPortal;
  }): Promise<{ requestId: string }> {
    const {
      authEmail,
      targetEmail,
      password,
      remember = false,
      clientIp,
      userAgent,
      errorMessage = LoginOtpService.GENERIC_AUTH_ERROR,
      isEligible = true,
      authPortal = "standard",
    } = params;

    const session = await authenticateAndExtractSession(
      authEmail,
      password,
      remember,
      clientIp,
      userAgent,
      errorMessage,
      this.logger,
    );

    if (!isEligible) {
      await revokeBetterAuthSessionByCookies(session.sessionCookies);
      this.logger.warn(
        `Login OTP bloqueado tras verificar contraseña: cuenta no elegible o sin rol requerido para el portal (${maskEmail(targetEmail)}).`,
      );
      throw new UnauthorizedException(errorMessage);
    }

    return executeDispatchOtpAndSave(
      this.otpModel,
      this.birdVerifyService,
      this.logger,
      {
        targetEmail,
        session,
        sessionEncKey: this.sessionEncKey,
        windowMs: this.EMAIL_INITIATE_WINDOW_MS,
        maxSends: this.EMAIL_INITIATE_MAX,
        errorMessage,
        remember,
        authPortal,
      },
    );
  }

  async initiateLogin(
    email: string,
    password: string,
    rememberMe?: boolean,
    clientIp?: string,
    userAgent?: string,
    turnstileToken?: string,
  ): Promise<{ requestId: string }> {
    await verifyTurnstileToken(turnstileToken, clientIp, this.logger);
    const candidate = await findAndValidateStandardUser(this.userModel, email);
    return this.authenticateAndDispatch({
      ...candidate,
      password,
      remember: rememberMe === true,
      clientIp,
      userAgent,
      authPortal: "standard",
    });
  }

  async initiateFasciaLogin(
    username: string,
    password: string,
    rememberMe?: boolean,
    clientIp?: string,
    userAgent?: string,
    turnstileToken?: string,
  ): Promise<{ requestId: string }> {
    await verifyTurnstileToken(turnstileToken, clientIp, this.logger);
    const candidate = await findAndValidateFasciaUser(
      this.userModel,
      username,
      this.logger,
    );
    return this.authenticateAndDispatch({
      ...candidate,
      password,
      remember: rememberMe === true,
      clientIp,
      userAgent,
      authPortal: "fascia",
      errorMessage:
        "Error al iniciar sesión en Fascia. Verifica tus credenciales.",
    });
  }

  async initiateConsoleLogin(
    email: string,
    username: string,
    password: string,
    rememberMe?: boolean,
    clientIp?: string,
    userAgent?: string,
    turnstileToken?: string,
  ): Promise<{ requestId: string }> {
    await verifyTurnstileToken(turnstileToken, clientIp, this.logger);
    const candidate = await findAndValidateConsoleUser(
      this.userModel,
      email,
      username,
      this.logger,
    );
    return this.authenticateAndDispatch({
      ...candidate,
      password,
      remember: rememberMe === true,
      clientIp,
      userAgent,
      authPortal: "console",
      errorMessage: "Error al iniciar sesión en la Consola Administrativa.",
    });
  }

  async initiateSuperAdminLogin(
    email: string,
    username: string,
    password: string,
    rememberMe?: boolean,
    clientIp?: string,
    userAgent?: string,
    turnstileToken?: string,
  ): Promise<{ requestId: string }> {
    await verifyTurnstileToken(turnstileToken, clientIp, this.logger);
    const candidate = await findAndValidateSuperAdminUser(
      this.userModel,
      email,
      username,
      this.logger,
    );
    return this.authenticateAndDispatch({
      ...candidate,
      password,
      remember: rememberMe === true,
      clientIp,
      userAgent,
      authPortal: "superadmin",
      errorMessage: "Error al iniciar sesión como Superadministrador.",
    });
  }

  async verifyOtp(
    requestId: string,
    code: string,
  ): Promise<{ cookies: string[]; setCookieHeaders: string[] }> {
    return executeVerifyOtp({
      otpModel: this.otpModel,
      birdVerifyService: this.birdVerifyService,
      requestId,
      code,
      sessionEncKey: this.sessionEncKey,
      logger: this.logger,
    });
  }

  async resendOtp(requestId: string): Promise<{
    message: string;
    requestId: string;
    expiresInSeconds: number;
    maskedEmail: string;
  }> {
    return executeResendOtp({
      otpModel: this.otpModel,
      birdVerifyService: this.birdVerifyService,
      requestId,
      sessionEncKey: this.sessionEncKey,
      windowMs: this.EMAIL_INITIATE_WINDOW_MS,
      maxSends: this.EMAIL_INITIATE_MAX,
      logger: this.logger,
    });
  }

  async invalidatePending(email: string): Promise<void> {
    const normalized = email.toLowerCase();
    const pendingRecords = await this.otpModel
      .find({
        email: normalized,
        status: "pending",
      })
      .limit(50);
    await Promise.all(
      pendingRecords.map((rec: LoginOtpDocument) =>
        revokeEncryptedOtpSession(rec, this.sessionEncKey, this.logger),
      ),
    );
    await this.otpModel.updateMany(
      { email: normalized, status: "pending" },
      { status: "expired" },
    );
  }
}
