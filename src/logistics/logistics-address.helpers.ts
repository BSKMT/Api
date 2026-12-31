import type { Model } from "mongoose";
import {
  BranchStatus,
  type BranchDocument,
} from "../inventory/schemas/branch.schema";
import type { OrderDocument } from "../shop/schemas/order.schema";
import type { ProductDocument } from "../shop/schemas/product.schema";
import type { UsersService } from "../users/users.service";
import type { ShipmentDocument } from "./schemas/shipment.schema";
import type { StructuredShippingAddress } from "./skydropx.types";

export async function resolveOriginBranch(
  branchModel: Model<BranchDocument>,
  branchId?: string | null,
  defaultOriginBranchId?: string | null,
): Promise<BranchDocument | null> {
  if (branchId) {
    const found = await branchModel
      .findOne({ _id: branchId, status: BranchStatus.ACTIVE })
      .lean();
    if (found) return found;
  }
  if (defaultOriginBranchId) {
    const defFound = await branchModel
      .findOne({ _id: defaultOriginBranchId, status: BranchStatus.ACTIVE })
      .lean();
    if (defFound) return defFound;
  }
  const primary = await branchModel
    .findOne({ status: BranchStatus.ACTIVE, isDefault: true })
    .lean();
  if (primary) return primary;
  return branchModel
    .findOne({ status: BranchStatus.ACTIVE })
    .sort({ createdAt: 1 })
    .lean();
}

export async function findShipmentByIdOrCode(
  shipmentModel: Model<ShipmentDocument>,
  idOrCode: string,
): Promise<ShipmentDocument | null> {
  const clean = idOrCode.trim();
  if (/^[0-9a-fA-F]{24}$/.test(clean)) {
    const byId = await shipmentModel.findById(clean);
    if (byId) return byId;
  }
  return shipmentModel.findOne({
    $or: [{ shipmentCode: clean }, { orderNumber: clean }],
  });
}

export async function loadOrderProductPairs(
  productModel: Model<ProductDocument>,
  order: Pick<OrderDocument, "items">,
): Promise<Array<{ product: ProductDocument; quantity: number }>> {
  const slugs = order.items.map((i) => i.productSlug);
  const products = await productModel.find({ slug: { $in: slugs } }).lean();
  const bySlug = new Map(products.map((p) => [p.slug, p]));
  return order.items
    .map((i) => {
      const product = bySlug.get(i.productSlug);
      return product ? { product, quantity: i.quantity } : null;
    })
    .filter((x): x is NonNullable<typeof x> => x !== null);
}

interface UserProfileShippingFields {
  profile?: {
    "datos-personales"?: {
      primerNombre?: string;
      primerApellido?: string;
    };
    contacto?: {
      direccionResidencia?: string;
      barrio?: string;
      ciudad?: string;
      departamento?: string;
      codigoPostal?: string;
      celular?: string;
      telefono?: string;
    };
  };
  phone?: string;
}

export async function resolveOrderDestinationAddress(
  usersService: UsersService | undefined,
  order: OrderDocument,
): Promise<StructuredShippingAddress | null> {
  const structured = order.shippingDestination;
  const user = usersService ? await usersService.findById(order.userId) : null;
  const userFields = user as unknown as UserProfileShippingFields | null;
  const personal = userFields?.profile?.["datos-personales"];
  const contacto = userFields?.profile?.contacto;

  const fullName =
    structured?.recipientName?.trim() ||
    [personal?.primerNombre, personal?.primerApellido]
      .filter(Boolean)
      .join(" ")
      .trim() ||
    "Miembro BSKMT";
  const street1 =
    structured?.street1?.trim() ||
    contacto?.direccionResidencia?.trim() ||
    order.shippingAddress?.split("|")[0]?.trim() ||
    "";
  const postalCode = (
    structured?.postalCode ||
    contacto?.codigoPostal ||
    ""
  ).replace(/\D/g, "");
  const areaLevel1 =
    structured?.department?.trim() || contacto?.departamento?.trim() || "";
  const areaLevel2 = structured?.city?.trim() || contacto?.ciudad?.trim() || "";
  const phone =
    structured?.phone?.trim() ||
    contacto?.celular?.trim() ||
    contacto?.telefono?.trim() ||
    userFields?.phone?.trim() ||
    "";
  const email = structured?.email?.trim() || user?.email?.trim() || "";
  const reference =
    structured?.reference?.trim() ||
    contacto?.barrio?.trim() ||
    "Entrega domicilio cliente BSKMT";

  if (!street1 || !postalCode || !areaLevel1 || !areaLevel2) {
    return null;
  }

  return {
    name: fullName.slice(0, 30),
    street1: street1.slice(0, 45),
    apartmentNumber: structured?.apartmentNumber?.trim() || null,
    areaLevel1,
    areaLevel2,
    areaLevel3:
      structured?.neighborhood?.trim() || contacto?.barrio?.trim() || null,
    postalCode,
    countryCode: (structured?.countryCode || "CO").toUpperCase(),
    phone: phone || "3169588444",
    email: email || "contacto@bskmt.com",
    reference: reference.slice(0, 40),
  };
}
