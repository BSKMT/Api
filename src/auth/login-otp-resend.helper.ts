import {
  BadRequestException,
  GoneException,
  HttpException,
  HttpStatus,
  Logger,
  ServiceUnavailableException,
} from "@nestjs/common";
import { Model } from "mongoose";
import { LoginOtpDocument } from "./schemas/login-otp.schema";
import { BirdVerifyService } from "../bird-verify/bird-verify.service";
import { decryptSessionCookies } from "./login-otp-crypto.helper";
import {
  assertEmailThrottle,
  extendPendingOtpSessionTtl,
} from "./login-otp-session.helper";
import { maskEmail } from "../common/utils/log-redact.util";

export interface ExecuteResendOtpParams {
  otpModel: Model<LoginOtpDocument>;
  birdVerifyService: BirdVerifyService;
  requestId: string;
  sessionEncKey: Buffer;
  windowMs: number;
  maxSends: number;
  logger: Logger;
}

export async function executeResendOtp(
  params: ExecuteResendOtpParams,
): Promise<{
  message: string;
  requestId: string;
  expiresInSeconds: number;
  maskedEmail: string;
}> {
  const {
    otpModel,
    birdVerifyService,
    requestId,
    sessionEncKey,
    windowMs,
    maxSends,
    logger,
  } = params;

  if (!birdVerifyService.isConfigured()) {
    throw new ServiceUnavailableException(
      "El servicio de verificación no está disponible en este momento.",
    );
  }

  const now = new Date();
  const cooldownCutoff = new Date(now.getTime() - 60_000);

  const candidate = await otpModel.findOne({
    requestId,
    status: "pending",
  });
  if (!candidate || candidate.expiresAt <= now || candidate.attempts >= 5) {
    throw new GoneException(
      "La solicitud de verificación no existe o ha expirado.",
    );
  }
  if (
    candidate.resendCount >= 3 ||
    (candidate.lastResentAt && candidate.lastResentAt > cooldownCutoff)
  ) {
    throw new BadRequestException(
      "Has superado el límite de reenvíos o debes esperar 60 segundos antes de solicitar otro código.",
    );
  }

  await assertEmailThrottle(
    otpModel,
    candidate.email,
    windowMs,
    maxSends,
    logger,
  );

  const prevLastResentAt = candidate.lastResentAt ?? null;
  const newExpiresAt = new Date(Date.now() + 15 * 60 * 1000);

  const otpRecord = await otpModel.findOneAndUpdate(
    {
      _id: candidate._id,
      status: "pending",
      attempts: { $lt: 5 },
      expiresAt: { $gt: now },
      resendCount: { $lt: 3 },
      $or: [
        { lastResentAt: null },
        { lastResentAt: { $exists: false } },
        { lastResentAt: { $lte: cooldownCutoff } },
      ],
    },
    {
      $inc: { resendCount: 1 },
      $set: { lastResentAt: now },
    },
    { returnDocument: "after" },
  );

  if (!otpRecord) {
    throw new BadRequestException(
      "Has superado el límite de reenvíos o debes esperar 60 segundos antes de solicitar otro código.",
    );
  }

  let birdRes: { id: string };
  try {
    birdRes = await birdVerifyService.createEmailVerification(otpRecord.email, {
      purpose: "login_resend",
      requestId,
    });
  } catch (err: unknown) {
    await otpModel
      .updateOne(
        { _id: otpRecord._id },
        {
          $inc: { resendCount: -1 },
          $set: { lastResentAt: prevLastResentAt },
        },
      )
      .catch(() => {});
    const errMsg = err instanceof Error ? err.message : String(err);
    logger.error(
      `resendOtp Bird failure for ${maskEmail(otpRecord.email)}: ${errMsg}`,
    );
    if (/rate|429|too many|retry/i.test(errMsg)) {
      throw new HttpException(
        "El servicio de verificación está saturado. Intenta de nuevo en un minuto.",
        HttpStatus.TOO_MANY_REQUESTS,
        { cause: err },
      );
    }
    throw new ServiceUnavailableException(
      "No fue posible reenviar el código de verificación. Intenta de nuevo en unos momentos.",
    );
  }

  otpRecord.birdVerificationId = birdRes.id;
  otpRecord.expiresAt = newExpiresAt;
  otpRecord.attempts = 0;
  await otpRecord.save();

  const rawCookies = decryptSessionCookies(
    otpRecord.sessionCookies,
    sessionEncKey,
    logger,
  );
  await extendPendingOtpSessionTtl(rawCookies, logger);

  return {
    message: "Nuevo código de seguridad enviado.",
    requestId,
    expiresInSeconds: 300,
    maskedEmail: maskEmail(otpRecord.email),
  };
}
