import {
  Logger,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
} from "@nestjs/common";
import { Model } from "mongoose";
import { UserDocument, UserRole } from "../../users/schemas/user.schema";
import { NotificationsService } from "../../notifications/notifications.service";
import {
  NotificationType,
  NotificationPriority,
} from "../../notifications/schemas/notification.schema";
import {
  calculateActivationExpiry,
  calculateExtensionExpiry,
} from "./admin-membership.helpers";
import { sanitizeForLog } from "../../common/utils/log-redact.util";

const BLOCKED_ADMIN_ROLES = new Set<string>([
  UserRole.SUPERADMIN,
  UserRole.ADMIN,
]);

const PROTECTED_STAFF_ROLES = new Set<string>([
  UserRole.SUPERADMIN,
  UserRole.ADMIN,
  UserRole.GESTOR,
  UserRole.ROAD_CAPTAIN,
  UserRole.EVENT_MANAGER,
  UserRole.MODERATOR,
]);

export async function executeActivateMembership(
  userModel: Model<UserDocument>,
  notificationsService: NotificationsService,
  logger: Logger,
  userId: string,
  actorId = "",
) {
  const user = await userModel.findById(userId);
  if (!user) {
    throw new NotFoundException("Usuario no encontrado");
  }
  const currentRole = String(user.role);
  if (BLOCKED_ADMIN_ROLES.has(currentRole)) {
    throw new ForbiddenException(
      "No se puede alterar el rol ni estado de membresía de una cuenta administrativa o de Superadministrador.",
    );
  }

  const { baseDate, expiry } = calculateActivationExpiry(
    user.membershipExpiryDate,
  );

  if (!PROTECTED_STAFF_ROLES.has(currentRole)) {
    user.role = UserRole.MEMBER;
  }
  user.membershipLevel = "Legend";
  user.membershipStartDate = user.membershipStartDate ?? baseDate;
  user.membershipPaymentPlan = user.membershipPaymentPlan ?? "single";
  user.installmentsPaid = user.installmentsPaid ?? 12;
  user.membershipExpiryDate = expiry;
  user.membershipGracePeriodEnd = null;
  user.membershipExpired = false;
  await user.save();

  await notificationsService.create({
    userId,
    type: NotificationType.MEMBERSHIP_ACTIVATED,
    title: "Membresía activada por administración",
    message: `Un administrador activó tu membresía Legend hasta el ${expiry.toLocaleDateString("es-CO")}.`,
    priority: NotificationPriority.HIGH,
    metadata: { adminAction: true, newExpiry: expiry.toISOString() },
  });

  logger.log(
    `Membership admin-activated: user=${sanitizeForLog(userId)} expiry=${expiry.toISOString()} actor=${sanitizeForLog(actorId)}`,
  );
  return {
    userId,
    role: user.role,
    membershipLevel: user.membershipLevel,
    membershipExpiryDate: user.membershipExpiryDate,
    membershipPaymentPlan: user.membershipPaymentPlan,
  };
}

export interface ExtendMembershipOptions {
  unit: string;
  amount?: number;
  baseDateStr?: string;
  actorId?: string;
}

export async function executeExtendMembership(
  userModel: Model<UserDocument>,
  notificationsService: NotificationsService,
  logger: Logger,
  userId: string,
  options: ExtendMembershipOptions,
) {
  const { unit, amount = 1, baseDateStr, actorId = "" } = options;
  const user = await userModel.findById(userId);
  if (!user) {
    throw new NotFoundException("Usuario no encontrado");
  }
  if ((user.role as UserRole) !== UserRole.MEMBER) {
    throw new BadRequestException(
      "El usuario no tiene membresía activa para extender",
    );
  }

  const expiry = calculateExtensionExpiry(
    user.membershipExpiryDate,
    unit,
    amount,
    baseDateStr,
  );

  user.membershipExpiryDate = expiry;
  user.membershipGracePeriodEnd = null;
  user.membershipExpired = false;
  await user.save();

  await notificationsService.create({
    userId,
    type: NotificationType.MEMBERSHIP_ACTIVATED,
    title: "Membresía extendida por administración",
    message: `Un administrador extendió tu membresía Legend hasta el ${expiry.toLocaleDateString("es-CO")}.`,
    priority: NotificationPriority.MEDIUM,
    metadata: { adminAction: true, unit, newExpiry: expiry.toISOString() },
  });

  logger.log(
    `Membership admin-extended: user=${sanitizeForLog(userId)} unit=${sanitizeForLog(unit)} newExpiry=${expiry.toISOString()} actor=${sanitizeForLog(actorId)}`,
  );
  return { userId, membershipExpiryDate: user.membershipExpiryDate };
}

export async function executeRevokeMembership(
  userModel: Model<UserDocument>,
  notificationsService: NotificationsService,
  logger: Logger,
  userId: string,
  actorId = "",
) {
  const user = await userModel.findById(userId);
  if (!user) {
    throw new NotFoundException("Usuario no encontrado");
  }
  const currentRole = String(user.role);
  if (BLOCKED_ADMIN_ROLES.has(currentRole)) {
    throw new ForbiddenException(
      "No se puede revocar ni degradar el rol de una cuenta administrativa o de Superadministrador.",
    );
  }

  if (!PROTECTED_STAFF_ROLES.has(currentRole)) {
    user.role = UserRole.USER;
  }
  user.membershipLevel = null;
  user.membershipStartDate = null;
  user.membershipExpiryDate = null;
  user.membershipPaymentPlan = null;
  user.installmentsPaid = 0;
  user.membershipGracePeriodEnd = null;
  user.membershipExpired = true;
  user.renewalInstallmentsPaid = 0;
  await user.save();

  await notificationsService.create({
    userId,
    type: NotificationType.MEMBERSHIP_REVOKED,
    title: "Membresía revocada por administración",
    message:
      "Un administrador revocó tu membresía Legend. Si crees que es un error, contáctanos.",
    priority: NotificationPriority.HIGH,
    metadata: { adminAction: true },
  });

  logger.log(
    `Membership admin-revoked: user=${sanitizeForLog(userId)} actor=${sanitizeForLog(actorId)}`,
  );
  return { userId, role: user.role };
}
