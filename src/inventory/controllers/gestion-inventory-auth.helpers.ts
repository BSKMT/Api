import { ForbiddenException } from "@nestjs/common";
import type { Request } from "express";
import { UserRole, UserSubrole } from "../../users/schemas/user.schema";
import { InventoryEntityType } from "../schemas/inventory-movement.schema";
import type { BranchDocument } from "../schemas/branch.schema";
import { ensureString } from "../../common/utils/sanitize-query.util";

export interface AuthenticatedGestionUser {
  userId: string;
  email?: string;
  name?: string | null;
  role?: string;
  subrol?: string | null;
  adminPermissions?: string[];
  assignedBranchId?: string | null;
}

export interface AuthenticatedGestionRequest extends Request {
  user: AuthenticatedGestionUser;
}

const STORE_SUBROLES = new Set<string>([
  UserSubrole.LIDER_TIENDA,
  UserSubrole.GESTOR_TIENDA,
]);

export function isUnrestrictedCaller(user: AuthenticatedGestionUser): boolean {
  if (user.role === (UserRole.SUPERADMIN as string)) return true;
  if (
    user.role === (UserRole.ADMIN as string) &&
    Array.isArray(user.adminPermissions) &&
    user.adminPermissions.includes("*")
  ) {
    return true;
  }
  return false;
}

export function canGestionAccessEntity(
  user: AuthenticatedGestionUser,
  entityType: InventoryEntityType,
): boolean {
  if (isUnrestrictedCaller(user)) return true;
  if (user.role === (UserRole.ADMIN as string)) {
    const perms = Array.isArray(user.adminPermissions)
      ? user.adminPermissions
      : [];
    if (perms.includes("inventory")) return true;
    if (entityType === InventoryEntityType.PRODUCT) {
      return perms.includes("store");
    }
    if (entityType === InventoryEntityType.EVENT) {
      return perms.includes("events");
    }
    return perms.includes("courses");
  }
  const subrol = (user.subrol ?? "").trim();
  if (entityType === InventoryEntityType.PRODUCT) {
    return (
      STORE_SUBROLES.has(subrol) ||
      subrol === (UserSubrole.GESTOR_OFICINA as string)
    );
  }
  if (entityType === InventoryEntityType.EVENT) {
    return subrol === (UserSubrole.LIDER_EVENTOS as string);
  }
  return (
    subrol === (UserSubrole.LIDER_CURSOS as string) ||
    subrol === (UserSubrole.GESTOR_OFICINA as string)
  );
}

export function canGestionSyncEntity(
  user: AuthenticatedGestionUser,
  entityType: InventoryEntityType,
): boolean {
  if (isUnrestrictedCaller(user)) return true;
  if (user.role === (UserRole.ADMIN as string)) {
    return canGestionAccessEntity(user, entityType);
  }
  const subrol = (user.subrol ?? "").trim();
  if (entityType === InventoryEntityType.PRODUCT) {
    return STORE_SUBROLES.has(subrol);
  }
  if (entityType === InventoryEntityType.EVENT) {
    return subrol === (UserSubrole.LIDER_EVENTOS as string);
  }
  return subrol === (UserSubrole.LIDER_CURSOS as string);
}

export function resolveGestionBranchScope(
  user: AuthenticatedGestionUser,
  requestedBranchId?: unknown,
): string | undefined {
  const cleanRequested = ensureString(requestedBranchId)?.trim();
  if (isUnrestrictedCaller(user)) return cleanRequested;
  const assigned = user.assignedBranchId?.trim();
  if (!assigned) return cleanRequested;
  if (cleanRequested && cleanRequested !== assigned) {
    throw new ForbiddenException(
      "Tu cuenta solo está autorizada para operar sobre tu sucursal asignada.",
    );
  }
  return assigned;
}

export function resolveAllowedGestionEntityTypes(
  user: AuthenticatedGestionUser,
): InventoryEntityType[] {
  return [
    InventoryEntityType.PRODUCT,
    InventoryEntityType.EVENT,
    InventoryEntityType.COURSE,
  ].filter((et) => canGestionAccessEntity(user, et));
}

export function resolveSafeGestionActorLabel(
  user: AuthenticatedGestionUser,
): string {
  const name = user.name?.trim();
  if (name) return name.slice(0, 120);
  return `staff:${user.userId.slice(-6)}`;
}

export function sanitizeGestionBranch(branch: BranchDocument) {
  return {
    _id: branch._id,
    code: branch.code,
    slug: branch.slug,
    name: branch.name,
    type: branch.type,
    status: branch.status,
    isDefault: Boolean(branch.isDefault),
    isOnlineFulfillmentEnabled: Boolean(branch.isOnlineFulfillmentEnabled),
    allowsPickup: Boolean(branch.allowsPickup),
    allowsPosSales: Boolean(branch.allowsPosSales),
    address: branch.address ?? null,
    city: branch.city ?? null,
    department: branch.department ?? null,
    phone: branch.phone ?? null,
    schedule: branch.schedule ?? null,
    alegraWarehouseId: branch.alegraWarehouseId ?? null,
  };
}
