import { createHash, randomBytes } from "node:crypto";
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { InjectModel } from "@nestjs/mongoose";
import { Model } from "mongoose";
import type { EnvironmentConfig } from "../config/config.interface";
import { KvCacheService } from "../kv/kv-cache.service";
import {
  decryptSensitiveField,
  encryptSensitiveField,
} from "../common/crypto/field-encryption.helper";
import {
  AuditSeverity,
  SecurityAuditService,
} from "../common/audit/security-audit.service";
import { sanitizeForLog } from "../common/utils/log-redact.util";
import {
  isActiveLegendMember,
  isActiveMember,
} from "../common/utils/membership-access.util";
import { ensureString } from "../common/utils/sanitize-query.util";
import { parsePositiveInt } from "../common/utils/pagination.util";
import {
  Product,
  ProductDocument,
  ProductStatus,
} from "../shop/schemas/product.schema";
import {
  Order,
  OrderDocument,
  OrderFulfillmentType,
  OrderStatus,
} from "../shop/schemas/order.schema";
import {
  Branch,
  BranchDocument,
  BranchStatus,
} from "../inventory/schemas/branch.schema";
import { UsersService } from "../users/users.service";
import { NotificationsService } from "../notifications/notifications.service";
import { BirdRealtimeService } from "../bird/bird-realtime.service";
import { BirdEmailService } from "../bird/bird-email.service";
import { Shipment, ShipmentDocument } from "./schemas/shipment.schema";
import {
  ShippingQuotation,
  ShippingQuotationDocument,
} from "./schemas/shipping-quotation.schema";
import { SkydropxHttpClient } from "./skydropx-http.client";
import { SkydropxConfigService } from "./skydropx-config.service";
import {
  computeWebhookDedupHash,
  extractSkydropxWebhookEvent,
  mapSkydropxStatusToShipmentStatus,
  sanitizeExternalHttpsUrl,
} from "./skydropx-webhook.helpers";
import {
  buildRecipientSummary,
  buildSkydropxAddressPayload,
  computeParcelFromProducts,
  generateShipmentCode,
  mapAndRankSkydropxRates,
  maskRecipientName,
  resolveOriginAddressForBranch,
} from "./logistics-parcel.helpers";
import { dispatchRealtimeShipmentNotification } from "./skydropx-notifications.helper";
import {
  ShipmentSourceType,
  ShipmentStatus,
  TERMINAL_SHIPMENT_STATUSES,
  type QuotedRateView,
  type ShipmentParcelSnapshot,
  type ShipmentTrackingEventRecord,
  type SkydropxAuditContext,
  type SkydropxRawShipmentResponse,
  type SkydropxRawTrackingEvent,
  type StructuredShippingAddress,
} from "./skydropx.types";
import type {
  CancelShipmentDto,
  CreateManualShipmentDto,
  PurchaseOrderLabelDto,
  QuoteShippingDto,
  SchedulePickupDto,
} from "./dto/logistics.dto";

const QUOTATION_TTL_MS = 24 * 60 * 60 * 1000;
const TRACKING_SWEEP_STALE_MS = 15 * 60 * 1000;
const LABEL_CREATING_POLL_MS = 15 * 1000;
const WEBHOOK_DEDUP_TTL_SECONDS = 7 * 24 * 60 * 60;

export interface VerifiedCheckoutRate {
  quotationId: string;
  rateId: string;
  carrierName: string;
  carrierDisplayName: string;
  serviceName: string;
  shippingCost: number;
  estimatedDays: number | null;
  branchId: string | null;
  parcel: ShipmentParcelSnapshot;
}

@Injectable()
export class LogisticsService {
  private readonly logger = new Logger(LogisticsService.name);
  private readonly panelUrl: string;

  constructor(
    @InjectModel(Shipment.name)
    private readonly shipmentModel: Model<ShipmentDocument>,
    @InjectModel(ShippingQuotation.name)
    private readonly quotationModel: Model<ShippingQuotationDocument>,
    @InjectModel(Order.name)
    private readonly orderModel: Model<OrderDocument>,
    @InjectModel(Product.name)
    private readonly productModel: Model<ProductDocument>,
    @InjectModel(Branch.name)
    private readonly branchModel: Model<BranchDocument>,
    private readonly httpClient: SkydropxHttpClient,
    private readonly skydropxConfig: SkydropxConfigService,
    private readonly configService: ConfigService<EnvironmentConfig>,
    private readonly securityAudit: SecurityAuditService,
    @Optional() private readonly kvCache?: KvCacheService,
    @Optional() private readonly usersService?: UsersService,
    @Optional() private readonly notificationsService?: NotificationsService,
    @Optional() private readonly realtimeService?: BirdRealtimeService,
    @Optional() private readonly emailService?: BirdEmailService,
  ) {
    this.panelUrl =
      this.configService.get<string>("PANEL_URL", { infer: true })?.trim() ||
      "https://dash.bskmt.com";
  }

  private async resolveOriginBranch(
    branchId?: string | null,
    defaultOriginBranchId?: string | null,
  ): Promise<BranchDocument | null> {
    if (branchId) {
      const found = await this.branchModel
        .findOne({ _id: branchId, status: BranchStatus.ACTIVE })
        .lean();
      if (found) return found;
    }
    if (defaultOriginBranchId) {
      const defFound = await this.branchModel
        .findOne({ _id: defaultOriginBranchId, status: BranchStatus.ACTIVE })
        .lean();
      if (defFound) return defFound;
    }
    const primary = await this.branchModel
      .findOne({ status: BranchStatus.ACTIVE, isDefault: true })
      .lean();
    if (primary) return primary;
    return this.branchModel
      .findOne({ status: BranchStatus.ACTIVE })
      .sort({ createdAt: 1 })
      .lean();
  }

  // ── Live Multi-Carrier Quoting ──────────────────────────────────────

  private async resolveParcelForOrderQuotation(
    actorUserId: string,
    dto: QuoteShippingDto,
    config: Awaited<ReturnType<SkydropxConfigService["assertOperational"]>>,
    isStaffContext: boolean,
  ): Promise<{
    branchId: string | null;
    parcel: ShipmentParcelSnapshot;
    freeShippingApplied: boolean;
  }> {
    const order = await this.orderModel
      .findOne({ orderNumber: dto.orderNumber!.trim() })
      .lean();
    if (!order) {
      throw new NotFoundException("Pedido no encontrado para cotizar envío.");
    }
    if (!isStaffContext && order.userId !== actorUserId) {
      throw new ForbiddenException(
        "No tienes permiso para cotizar este pedido.",
      );
    }
    const slugs = order.items.map((i) => i.productSlug);
    const products = await this.productModel
      .find({ slug: { $in: slugs } })
      .lean();
    const bySlug = new Map(products.map((p) => [p.slug, p]));
    const pairs = order.items
      .map((i) => {
        const product = bySlug.get(i.productSlug);
        return product ? { product, quantity: i.quantity } : null;
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);
    const itemsSubtotal = order.itemsSubtotal ?? order.total;
    const computed = computeParcelFromProducts(pairs, config, itemsSubtotal);
    const parcel: ShipmentParcelSnapshot = dto.parcel
      ? {
          weightKg: dto.parcel.weightKg,
          lengthCm: dto.parcel.lengthCm,
          widthCm: dto.parcel.widthCm,
          heightCm: dto.parcel.heightCm,
          declaredAmount:
            dto.parcel.declaredAmount ?? computed.parcel.declaredAmount,
          packageType: dto.parcel.packageType ?? computed.parcel.packageType,
          consignmentNote:
            dto.parcel.consignmentNote ?? computed.parcel.consignmentNote,
          packageContent:
            dto.parcel.packageContent ?? computed.parcel.packageContent,
          itemsCount: computed.parcel.itemsCount,
        }
      : computed.parcel;
    return {
      branchId: dto.branchId ?? order.branchId ?? null,
      parcel,
      freeShippingApplied: false,
    };
  }

  private async resolveParcelForCartQuotation(
    actorUserId: string,
    dto: QuoteShippingDto,
    config: Awaited<ReturnType<SkydropxConfigService["assertOperational"]>>,
    isStaffContext: boolean,
  ): Promise<{
    branchId: string | null;
    parcel: ShipmentParcelSnapshot;
    freeShippingApplied: boolean;
  }> {
    const items = dto.items ?? [];
    const slugs = Array.from(new Set(items.map((i) => i.productSlug)));
    const products = await this.productModel
      .find({ slug: { $in: slugs }, status: ProductStatus.PUBLISHED })
      .lean();
    const bySlug = new Map(products.map((p) => [p.slug, p]));

    const user =
      !isStaffContext && this.usersService
        ? await this.usersService.findById(actorUserId)
        : null;
    const isMember = isActiveMember(user);
    const isLegend = isActiveLegendMember(user);

    let itemsSubtotal = 0;
    const pairs: Array<{ product: ProductDocument; quantity: number }> = [];
    for (const item of items) {
      const product = bySlug.get(item.productSlug);
      if (!product) {
        throw new NotFoundException(
          `Producto no encontrado: ${item.productSlug}`,
        );
      }
      const discount = isMember
        ? (product.memberDiscountPercent ?? 15) / 100
        : 0;
      itemsSubtotal +=
        Math.round(product.publicPrice * (1 - discount)) * item.quantity;
      pairs.push({ product, quantity: item.quantity });
    }

    const computed = computeParcelFromProducts(pairs, config, itemsSubtotal);
    const threshold = config.freeShippingThresholdCop;
    const freeShippingApplied =
      !isStaffContext &&
      (computed.allFreeShipping ||
        (config.legendFreeShipping && isLegend) ||
        (typeof threshold === "number" &&
          threshold > 0 &&
          itemsSubtotal >= threshold));
    return {
      branchId: dto.branchId ?? null,
      parcel: computed.parcel,
      freeShippingApplied,
    };
  }

  private async resolveQuotationInputs(
    actorUserId: string,
    dto: QuoteShippingDto,
    config: Awaited<ReturnType<SkydropxConfigService["assertOperational"]>>,
    isStaffContext: boolean,
  ): Promise<{
    branchId: string | null;
    parcel: ShipmentParcelSnapshot;
    freeShippingApplied: boolean;
  }> {
    if (dto.orderNumber) {
      return this.resolveParcelForOrderQuotation(
        actorUserId,
        dto,
        config,
        isStaffContext,
      );
    }
    if (dto.items && dto.items.length > 0) {
      return this.resolveParcelForCartQuotation(
        actorUserId,
        dto,
        config,
        isStaffContext,
      );
    }
    if (dto.parcel && isStaffContext) {
      const def = config.defaultParcel;
      return {
        branchId: dto.branchId ?? null,
        freeShippingApplied: false,
        parcel: {
          weightKg: dto.parcel.weightKg,
          lengthCm: dto.parcel.lengthCm,
          widthCm: dto.parcel.widthCm,
          heightCm: dto.parcel.heightCm,
          declaredAmount: dto.parcel.declaredAmount ?? 100_000,
          packageType: dto.parcel.packageType || def.packageType || "4G",
          consignmentNote:
            dto.parcel.consignmentNote || def.consignmentNote || "53101800",
          packageContent: dto.parcel.packageContent || def.packageContent,
          itemsCount: 1,
        },
      };
    }
    throw new BadRequestException(
      "Debes enviar items del carrito, un número de pedido o dimensiones del paquete.",
    );
  }

  async quoteShipping(
    actorUserId: string,
    dto: QuoteShippingDto,
    isStaffContext = false,
  ): Promise<{
    quotationId: string;
    origin: {
      city: string;
      department: string;
      postalCode: string;
      branchId: string | null;
    };
    destination: {
      city: string;
      department: string;
      postalCode: string;
      countryCode: string;
    };
    parcel: ShipmentParcelSnapshot;
    freeShippingApplied: boolean;
    rates: QuotedRateView[];
    expiresAt: Date;
  }> {
    const config = await this.skydropxConfig.assertOperational();
    if (!isStaffContext && !config.autoQuoteAtCheckout) {
      throw new BadRequestException(
        "La cotización automática de envíos está desactivada temporalmente.",
      );
    }

    const { branchId, parcel, freeShippingApplied } =
      await this.resolveQuotationInputs(
        actorUserId,
        dto,
        config,
        isStaffContext,
      );

    const branch = await this.resolveOriginBranch(
      branchId,
      config.defaultOriginBranchId,
    );
    const { address: originAddr, snapshot: originSnapshot } =
      resolveOriginAddressForBranch(branch, config);

    const destCountry = (dto.destination.countryCode || "CO").toUpperCase();
    const destPostal = dto.destination.postalCode.replace(/\D/g, "");
    const destCity = dto.destination.areaLevel2?.trim() || "";
    const destDept = dto.destination.areaLevel1?.trim() || "";

    const addressFromPayload: Record<string, unknown> =
      originAddr.skydropxAddressTemplateId
        ? { address_template_id: originAddr.skydropxAddressTemplateId }
        : {
            postal_code: originAddr.postalCode,
            area_level1: originAddr.areaLevel1,
            area_level2: originAddr.areaLevel2,
            country_code: originAddr.countryCode,
          };

    const addressToPayload: Record<string, unknown> = {
      postal_code: destPostal,
      country_code: destCountry,
      ...(destDept ? { area_level1: destDept } : {}),
      ...(destCity ? { area_level2: destCity } : {}),
      ...(dto.destination.areaLevel3?.trim()
        ? { area_level3: dto.destination.areaLevel3.trim() }
        : {}),
    };

    const useProtection =
      dto.packageProtected ?? Boolean(config.enableProtectionByDefault);
    const quotationPayload: Record<string, unknown> = {
      address_from: addressFromPayload,
      address_to: addressToPayload,
      declared_amount: parcel.declaredAmount,
      parcels: [
        {
          weight: parcel.weightKg,
          length: parcel.lengthCm,
          width: parcel.widthCm,
          height: parcel.heightCm,
          distance_unit: "CM",
          mass_unit: "KG",
          declared_amount: parcel.declaredAmount,
          package_protected: useProtection,
          ...(useProtection ? { declared_value: parcel.declaredAmount } : {}),
        },
      ],
      ...(dto.requestedCarriers && dto.requestedCarriers.length > 0
        ? { requested_carriers: dto.requestedCarriers }
        : {}),
    };

    const skydropxRes =
      await this.httpClient.createAndPollQuotation(quotationPayload);
    if (!skydropxRes.ok) {
      throw new BadRequestException(skydropxRes.message);
    }

    const rawQuotation = skydropxRes.data;
    const skydropxQuotationId =
      rawQuotation.id || `qt-${Date.now()}-${randomBytes(4).toString("hex")}`;
    const rates = mapAndRankSkydropxRates(rawQuotation.rates ?? [], {
      allowedCarriers: config.allowedCarriers ?? [],
      handlingFeeCop: isStaffContext ? 0 : (config.handlingFeeCop ?? 0),
      freeShippingApplied,
      hasOriginTemplate: Boolean(originSnapshot.skydropxAddressTemplateId),
    });

    const expiresAt = new Date(Date.now() + QUOTATION_TTL_MS);
    await this.quotationModel.findOneAndUpdate(
      { skydropxQuotationId },
      {
        $set: {
          userId: actorUserId,
          skydropxQuotationId,
          branchId: originSnapshot.branchId,
          originPostalCode: originSnapshot.postalCode,
          destinationPostalCode: destPostal,
          destinationCity: destCity || destPostal,
          destinationDepartment: destDept || "Colombia",
          destinationCountryCode: destCountry,
          originSnapshot,
          parcel,
          rates,
          freeShippingApplied,
          expiresAt,
        },
      },
      { upsert: true, new: true },
    );

    return {
      quotationId: skydropxQuotationId,
      origin: {
        city: originSnapshot.city,
        department: originSnapshot.department,
        postalCode: originSnapshot.postalCode,
        branchId: originSnapshot.branchId,
      },
      destination: {
        city: destCity || destPostal,
        department: destDept || "Colombia",
        postalCode: destPostal,
        countryCode: destCountry,
      },
      parcel,
      freeShippingApplied,
      rates,
      expiresAt,
    };
  }

  /**
   * Server-side tamper-proof checkout verification (NIST PR.DS-02 / OWASP A04).
   * Ensures the quotation belongs to the authenticated buyer, has not expired,
   * matches the destination postal code, and resolves the exact server-computed COP cost.
   */
  async validateCheckoutRate(
    userId: string,
    quotationId: string,
    rateId: string,
    destinationPostalCode?: string | null,
  ): Promise<VerifiedCheckoutRate> {
    const cleanQuoteId = quotationId.trim();
    const cleanRateId = rateId.trim();
    const quote = await this.quotationModel
      .findOne({
        skydropxQuotationId: cleanQuoteId,
        userId,
        expiresAt: { $gt: new Date() },
      })
      .lean();

    if (!quote) {
      throw new BadRequestException(
        "La cotización de envío expiró o no corresponde a tu sesión. Cotiza nuevamente antes de confirmar el pedido.",
      );
    }

    if (destinationPostalCode) {
      const cleanDest = destinationPostalCode.replace(/\D/g, "");
      if (cleanDest && cleanDest !== quote.destinationPostalCode) {
        throw new BadRequestException(
          "El código postal de entrega no coincide con la cotización seleccionada. Vuelve a cotizar el envío.",
        );
      }
    }

    const rate = quote.rates.find(
      (r) => r.rateId === cleanRateId && r.purchasable,
    );
    if (!rate) {
      throw new BadRequestException(
        "La tarifa de transportadora seleccionada no es válida o ya no está disponible.",
      );
    }

    return {
      quotationId: quote.skydropxQuotationId,
      rateId: rate.rateId,
      carrierName: rate.carrierName,
      carrierDisplayName: rate.carrierDisplayName,
      serviceName: rate.serviceName,
      shippingCost: Math.max(0, Math.round(rate.finalPriceCop)),
      estimatedDays: rate.days,
      branchId: quote.branchId ?? null,
      parcel: quote.parcel,
    };
  }

  // ── Automated Post-Payment Hook (Shop Orders) ───────────────────────

  async onShopOrderPaid(order: OrderDocument): Promise<void> {
    try {
      const isPickup =
        (order.fulfillmentType ?? OrderFulfillmentType.SHIPPING) ===
        OrderFulfillmentType.PICKUP;

      if (isPickup) {
        await dispatchRealtimeShipmentNotification(
          {
            notificationsService: this.notificationsService,
            realtimeService: this.realtimeService,
            emailService: this.emailService,
            usersService: this.usersService,
            panelUrl: this.panelUrl,
            logger: this.logger,
          },
          {
            userId: order.userId,
            shipmentCode: order.orderNumber,
            orderNumber: order.orderNumber,
            status: ShipmentStatus.ORDER_SYNCED,
          },
        );
        return;
      }

      const existing = await this.shipmentModel.findOne({
        orderNumber: order.orderNumber,
      });
      if (existing) {
        return;
      }

      const config = await this.skydropxConfig.getOrCreateConfig();
      const branch = await this.resolveOriginBranch(
        order.branchId,
        config.defaultOriginBranchId,
      );
      const { address: originAddr, snapshot: originSnapshot } =
        resolveOriginAddressForBranch(branch, config);

      const dest = await this.resolveOrderDestinationAddress(order);
      const products = await this.productModel
        .find({ slug: { $in: order.items.map((i) => i.productSlug) } })
        .lean();
      const bySlug = new Map(products.map((p) => [p.slug, p]));
      const pairs = order.items
        .map((i) => {
          const p = bySlug.get(i.productSlug);
          return p ? { product: p, quantity: i.quantity } : null;
        })
        .filter((x): x is NonNullable<typeof x> => x !== null);

      const { parcel } = computeParcelFromProducts(
        pairs,
        config,
        order.itemsSubtotal ?? order.total,
      );

      const shipmentCode = generateShipmentCode();
      const now = new Date();
      const shipment = await this.shipmentModel.create({
        shipmentCode,
        sourceType: ShipmentSourceType.SHOP_ORDER,
        orderNumber: order.orderNumber,
        orderId: String(order._id),
        relatedReference: order.orderNumber,
        userId: order.userId,
        branchId: originSnapshot.branchId,
        branchCode: originSnapshot.branchCode,
        branchName: originSnapshot.branchName,
        skydropxQuotationId: order.shippingQuoteId ?? null,
        skydropxRateId: order.shippingRateId ?? null,
        carrierName: order.carrierName ?? null,
        carrierDisplayName: order.carrierName ?? null,
        serviceName: order.carrierServiceName ?? null,
        currency: "COP",
        quotedPrice: order.shippingCost ?? 0,
        estimatedDays: order.estimatedDeliveryDays ?? null,
        status: ShipmentStatus.ORDER_SYNCED,
        recipientSummary: dest ? buildRecipientSummary(dest) : null,
        recipientPiiEncrypted: dest
          ? (encryptSensitiveField(dest) ?? null)
          : null,
        originSnapshot,
        parcel,
        trackingEvents: [
          {
            eventId: `order-paid:${order.orderNumber}`,
            status: ShipmentStatus.ORDER_SYNCED,
            rawStatus: "paid",
            description:
              "Pago confirmado. Pedido ingresado a la cola logística centralizada de BSK Motorcycle Team.",
            location: originSnapshot.city,
            occurredAt: now,
            source: "system",
          },
        ],
        lastNotifiedStatus: ShipmentStatus.ORDER_SYNCED,
        createdBy: "system:bold-payment",
      });

      await this.orderModel.updateOne(
        { _id: order._id },
        {
          $set: {
            shipmentId: String(shipment._id),
            shipmentStatus: ShipmentStatus.ORDER_SYNCED,
          },
        },
      );

      // Sync paid order to Skydropx central orders hub if enabled
      if (
        config.enabled &&
        config.autoCreateOrderInSkydropx &&
        this.httpClient.isConfigured() &&
        dest
      ) {
        const orderSyncRes = await this.httpClient.createOrder(
          {
            reference_number: order.orderNumber,
            payment_status: "paid",
            platform: "BSKMT",
            shipper_address: buildSkydropxAddressPayload(originAddr, true),
            recipient_address: buildSkydropxAddressPayload(dest, false),
            parcels: [
              {
                weight: parcel.weightKg,
                length: parcel.lengthCm,
                width: parcel.widthCm,
                height: parcel.heightCm,
                mass_unit: "kg",
                dimension_unit: "cm",
                declared_amount: parcel.declaredAmount,
                package_type: parcel.packageType,
                consignment_note: parcel.consignmentNote,
                quantity: 1,
              },
            ],
            shipping: {
              price: order.shippingCost ?? 0,
              service:
                order.carrierServiceName || order.carrierName || "Standard",
            },
          },
          `bskmt-order-${order.orderNumber}`,
        );
        if (orderSyncRes.ok && orderSyncRes.data?.data?.id) {
          shipment.skydropxOrderId = String(orderSyncRes.data.data.id);
          await shipment.save();
        }
      }

      // Notify user in real time that order is confirmed & preparing
      if (config.notifyCustomerOnTrackingChange) {
        await dispatchRealtimeShipmentNotification(
          {
            notificationsService: this.notificationsService,
            realtimeService: this.realtimeService,
            emailService: this.emailService,
            usersService: this.usersService,
            panelUrl: this.panelUrl,
            logger: this.logger,
          },
          {
            userId: order.userId,
            shipmentCode: shipment.shipmentCode,
            orderNumber: order.orderNumber,
            status: ShipmentStatus.ORDER_SYNCED,
            carrierDisplayName: shipment.carrierDisplayName,
          },
        );
      }

      // Optional SuperAdmin opt-in: auto-purchase pre-quoted label immediately on PAID
      if (
        config.enabled &&
        config.autoGenerateLabelOnPaid &&
        order.shippingRateId &&
        dest
      ) {
        await this.purchaseLabelForShipmentDocument(
          shipment,
          {
            rateId: order.shippingRateId,
            quotationId: order.shippingQuoteId ?? undefined,
            confirmPurchase: true,
            printingFormat: config.preferredPrintingFormat,
          },
          "system:auto-fulfill",
          {
            requestId: `auto-${order.orderNumber}`,
            clientIp: "system",
            path: "/api/payments/webhook",
            method: "POST",
          },
        ).catch((err: unknown) => {
          this.logger.warn(
            `Auto label generation deferred for ${sanitizeForLog(order.orderNumber)}: ${sanitizeForLog(err instanceof Error ? err.message : String(err))}`,
          );
        });
      }
    } catch (err: unknown) {
      this.logger.warn(
        `onShopOrderPaid non-fatal logistics hook error for ${sanitizeForLog(order.orderNumber)}: ${sanitizeForLog(err instanceof Error ? err.message : String(err))}`,
      );
    }
  }

  private async resolveOrderDestinationAddress(
    order: OrderDocument,
  ): Promise<StructuredShippingAddress | null> {
    const structured = order.shippingDestination;
    const user = this.usersService
      ? await this.usersService.findById(order.userId)
      : null;
    const personal = (
      user as unknown as {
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
      }
    )?.profile?.["datos-personales"];
    const contacto = (
      user as unknown as {
        profile?: {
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
      }
    )?.profile?.contacto;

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
    const areaLevel2 =
      structured?.city?.trim() || contacto?.ciudad?.trim() || "";
    const phone =
      structured?.phone?.trim() ||
      contacto?.celular?.trim() ||
      contacto?.telefono?.trim() ||
      (user as unknown as { phone?: string })?.phone?.trim() ||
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

  // ── Staff / Admin Label Purchase & Manual Physical Shipments ────────

  async purchaseLabelForOrder(
    orderNumber: string,
    dto: PurchaseOrderLabelDto,
    actorId: string,
    enforcedBranchId: string | null,
    auditCtx: SkydropxAuditContext,
  ): Promise<Record<string, unknown>> {
    if (!dto.confirmPurchase) {
      throw new BadRequestException(
        "Debes confirmar explícitamente la compra de la guía (confirmPurchase: true) antes de debitar saldo en Skydropx.",
      );
    }

    const order = await this.orderModel.findOne({
      orderNumber: orderNumber.trim(),
    });
    if (!order) {
      throw new NotFoundException("Pedido no encontrado.");
    }
    if (
      enforcedBranchId &&
      order.branchId &&
      order.branchId !== enforcedBranchId
    ) {
      throw new ForbiddenException(
        "Solo puedes generar guías para pedidos de tu sucursal asignada.",
      );
    }
    if (order.fulfillmentType === OrderFulfillmentType.PICKUP) {
      throw new BadRequestException(
        "Este pedido es para recogida presencial en sucursal; no requiere guía de envío.",
      );
    }
    if (
      order.status !== OrderStatus.PAID &&
      order.status !== OrderStatus.SHIPPED
    ) {
      throw new BadRequestException(
        `Solo se pueden generar guías para pedidos en estado PAID (estado actual: ${order.status}).`,
      );
    }

    let shipment = await this.shipmentModel.findOne({
      orderNumber: order.orderNumber,
      status: { $ne: ShipmentStatus.CANCELLED },
    });

    const config = await this.skydropxConfig.assertOperational();
    const branch = await this.resolveOriginBranch(
      dto.branchId ?? order.branchId,
      config.defaultOriginBranchId,
    );
    const { snapshot: originSnapshot } = resolveOriginAddressForBranch(
      branch,
      config,
    );

    if (!shipment) {
      const dest =
        (dto.destination
          ? {
              ...dto.destination,
              countryCode: (dto.destination.countryCode || "CO").toUpperCase(),
            }
          : await this.resolveOrderDestinationAddress(order)) ?? null;
      if (!dest) {
        throw new BadRequestException(
          "Falta la dirección estructurada de destino (calle, ciudad, departamento, código postal, teléfono, correo y referencia).",
        );
      }

      const products = await this.productModel
        .find({ slug: { $in: order.items.map((i) => i.productSlug) } })
        .lean();
      const bySlug = new Map(products.map((p) => [p.slug, p]));
      const pairs = order.items
        .map((i) => {
          const p = bySlug.get(i.productSlug);
          return p ? { product: p, quantity: i.quantity } : null;
        })
        .filter((x): x is NonNullable<typeof x> => x !== null);
      const { parcel } = computeParcelFromProducts(
        pairs,
        config,
        order.itemsSubtotal ?? order.total,
      );

      shipment = await this.shipmentModel.create({
        shipmentCode: generateShipmentCode(),
        sourceType: ShipmentSourceType.SHOP_ORDER,
        orderNumber: order.orderNumber,
        orderId: String(order._id),
        relatedReference: order.orderNumber,
        userId: order.userId,
        branchId: originSnapshot.branchId,
        branchCode: originSnapshot.branchCode,
        branchName: originSnapshot.branchName,
        skydropxQuotationId: dto.quotationId ?? order.shippingQuoteId ?? null,
        skydropxRateId: dto.rateId,
        currency: "COP",
        quotedPrice: order.shippingCost ?? 0,
        status: ShipmentStatus.ORDER_SYNCED,
        recipientSummary: buildRecipientSummary(dest),
        recipientPiiEncrypted: encryptSensitiveField(dest) ?? null,
        originSnapshot,
        parcel,
        createdBy: actorId,
      });
    } else if (dto.destination) {
      const cleanDest: StructuredShippingAddress = {
        ...dto.destination,
        countryCode: (dto.destination.countryCode || "CO").toUpperCase(),
      };
      shipment.recipientSummary = buildRecipientSummary(cleanDest);
      shipment.recipientPiiEncrypted = encryptSensitiveField(cleanDest) ?? null;
      await shipment.save();
    }

    return this.purchaseLabelForShipmentDocument(
      shipment,
      dto,
      actorId,
      auditCtx,
    );
  }

  async createManualShipment(
    dto: CreateManualShipmentDto,
    actorId: string,
    enforcedBranchId: string | null,
    auditCtx: SkydropxAuditContext,
  ): Promise<Record<string, unknown>> {
    const config = await this.skydropxConfig.assertOperational();
    const targetBranchId =
      enforcedBranchId ?? dto.branchId ?? config.defaultOriginBranchId;
    const branch = await this.resolveOriginBranch(
      targetBranchId,
      config.defaultOriginBranchId,
    );
    const { snapshot: originSnapshot } = resolveOriginAddressForBranch(
      branch,
      config,
    );

    const dest: StructuredShippingAddress = {
      name: dto.destination.name.trim(),
      company: dto.destination.company?.trim() || null,
      street1: dto.destination.street1.trim(),
      apartmentNumber: dto.destination.apartmentNumber?.trim() || null,
      areaLevel1: dto.destination.areaLevel1.trim(),
      areaLevel2: dto.destination.areaLevel2.trim(),
      areaLevel3: dto.destination.areaLevel3?.trim() || null,
      postalCode: dto.destination.postalCode.replace(/\D/g, ""),
      countryCode: (dto.destination.countryCode || "CO").toUpperCase(),
      phone: dto.destination.phone.trim(),
      email: dto.destination.email.trim().toLowerCase(),
      reference: dto.destination.reference.trim(),
    };

    const def = config.defaultParcel;
    const parcel: ShipmentParcelSnapshot = {
      weightKg: dto.parcel.weightKg,
      lengthCm: dto.parcel.lengthCm,
      widthCm: dto.parcel.widthCm,
      heightCm: dto.parcel.heightCm,
      declaredAmount: dto.parcel.declaredAmount ?? 100_000,
      packageType: dto.parcel.packageType || def.packageType || "4G",
      consignmentNote:
        dto.parcel.consignmentNote || def.consignmentNote || "53101800",
      packageContent: dto.parcel.packageContent || def.packageContent,
      itemsCount: 1,
    };

    const shipment = await this.shipmentModel.create({
      shipmentCode: generateShipmentCode(),
      sourceType: dto.sourceType,
      orderNumber: null,
      orderId: null,
      relatedReference: dto.relatedReference?.trim() || null,
      userId: dto.recipientUserId ?? null,
      branchId: originSnapshot.branchId,
      branchCode: originSnapshot.branchCode,
      branchName: originSnapshot.branchName,
      skydropxQuotationId: dto.quotationId ?? null,
      skydropxRateId: dto.rateId ?? null,
      currency: "COP",
      quotedPrice: 0,
      status: ShipmentStatus.QUOTE_PENDING,
      recipientSummary: buildRecipientSummary(dest),
      recipientPiiEncrypted: encryptSensitiveField(dest) ?? null,
      originSnapshot,
      parcel,
      trackingEvents: [
        {
          eventId: `created:${Date.now()}`,
          status: ShipmentStatus.QUOTE_PENDING,
          rawStatus: "created",
          description: `Despacho físico (${dto.sourceType}) registrado por staff BSKMT.`,
          location: originSnapshot.city,
          occurredAt: new Date(),
          source: "staff_manual",
        },
      ],
      createdBy: actorId,
    });

    if (dto.purchaseLabelNow) {
      if (!dto.rateId) {
        throw new BadRequestException(
          "Debes proporcionar rateId para comprar la guía inmediatamente.",
        );
      }
      if (!dto.confirmPurchase) {
        throw new BadRequestException(
          "Debes confirmar explícitamente la compra de la guía (confirmPurchase: true).",
        );
      }
      return this.purchaseLabelForShipmentDocument(
        shipment,
        {
          rateId: dto.rateId,
          quotationId: dto.quotationId,
          confirmPurchase: true,
          printingFormat: dto.printingFormat,
          protected: dto.protected,
          declaredValue: dto.declaredValue,
          packageType: parcel.packageType,
          consignmentNote: parcel.consignmentNote,
          packageContent: parcel.packageContent,
        },
        actorId,
        auditCtx,
      );
    }

    return this.formatStaffShipmentView(shipment, true);
  }

  private async purchaseLabelForShipmentDocument(
    shipment: ShipmentDocument,
    dto: PurchaseOrderLabelDto,
    actorId: string,
    auditCtx: SkydropxAuditContext,
  ): Promise<Record<string, unknown>> {
    if (
      shipment.skydropxShipmentId &&
      shipment.status !== ShipmentStatus.CANCELLED &&
      shipment.status !== ShipmentStatus.ERROR
    ) {
      throw new ConflictException(
        `Este envío ya posee una guía Skydropx activa (${shipment.skydropxShipmentId}).`,
      );
    }

    const config = await this.skydropxConfig.assertOperational();
    const branch = await this.resolveOriginBranch(
      dto.branchId ?? shipment.branchId,
      config.defaultOriginBranchId,
    );
    const { address: originAddr, snapshot: originSnapshot } =
      resolveOriginAddressForBranch(branch, config);

    const dest = shipment.recipientPiiEncrypted
      ? decryptSensitiveField<StructuredShippingAddress>(
          shipment.recipientPiiEncrypted,
        )
      : null;
    if (!dest?.street1 || !dest.postalCode) {
      throw new BadRequestException(
        "El envío no tiene una dirección de destino completa. Actualiza los datos de entrega antes de emitir la guía.",
      );
    }

    const def = config.defaultParcel;
    const parcel = shipment.parcel ?? {
      weightKg: def.weightKg,
      lengthCm: def.lengthCm,
      widthCm: def.widthCm,
      heightCm: def.heightCm,
      declaredAmount: 100_000,
      packageType: def.packageType,
      consignmentNote: def.consignmentNote,
      packageContent: def.packageContent,
      itemsCount: 1,
    };

    const packageType =
      dto.packageType || parcel.packageType || def.packageType || "4G";
    const consignmentNote =
      dto.consignmentNote ||
      parcel.consignmentNote ||
      def.consignmentNote ||
      "53101800";
    const packageContent = (
      dto.packageContent ||
      parcel.packageContent ||
      def.packageContent ||
      "Indumentaria BSK Motorcycle Team"
    ).slice(0, 120);
    const printingFormat =
      dto.printingFormat || config.preferredPrintingFormat || "standard";

    // Look up quoted rate metadata if saved in DB
    let matchedRate: QuotedRateView | null = null;
    if (dto.quotationId || shipment.skydropxQuotationId) {
      const q = await this.quotationModel
        .findOne({
          skydropxQuotationId: dto.quotationId ?? shipment.skydropxQuotationId,
        })
        .lean();
      matchedRate = q?.rates.find((r) => r.rateId === dto.rateId) ?? null;
    }

    const payload: Record<string, unknown> = {
      rate_id: dto.rateId,
      address_from: buildSkydropxAddressPayload(originAddr, true),
      address_to: buildSkydropxAddressPayload(dest, false),
      package_type: packageType,
      consignment_note: consignmentNote,
      package_content: packageContent,
      printing_format: printingFormat,
      packages: [
        {
          package_number: 1,
          package_type: packageType,
          consignment_note: consignmentNote,
          package_content: packageContent,
          package_protected: Boolean(dto.protected),
          ...(dto.protected && dto.declaredValue
            ? { declared_value: dto.declaredValue }
            : {}),
        },
      ],
      ...(shipment.skydropxOrderId
        ? { order_id: shipment.skydropxOrderId }
        : {}),
      ...(dto.protected
        ? {
            protected: true,
            declared_value: dto.declaredValue ?? parcel.declaredAmount,
          }
        : {}),
    };

    const idempotencyKey = `bskmt-lbl-${shipment.shipmentCode}-${dto.rateId.slice(0, 12)}`;
    const res = await this.httpClient.createShipment(payload, idempotencyKey);
    if (!res.ok) {
      shipment.errorDetail = res.message;
      await shipment.save();
      throw new BadRequestException(res.message);
    }

    this.applySkydropxShipmentSnapshot(
      shipment,
      res.data,
      matchedRate,
      printingFormat,
    );
    shipment.skydropxRateId = dto.rateId;
    shipment.skydropxQuotationId =
      dto.quotationId ?? shipment.skydropxQuotationId ?? null;
    shipment.originSnapshot = originSnapshot;
    shipment.parcel = {
      ...parcel,
      packageType,
      consignmentNote,
      packageContent,
    };
    shipment.updatedBy = actorId;
    shipment.errorDetail = null;

    this.appendUniqueTrackingEvent(shipment, {
      eventId: `label-purchased:${shipment.skydropxShipmentId ?? shipment.shipmentCode}`,
      status: shipment.status,
      rawStatus: shipment.skydropxWorkflowStatus ?? "created",
      description: shipment.trackingNumber
        ? `Guía ${shipment.trackingNumber} generada con ${shipment.carrierDisplayName || "transportadora"}.`
        : "Guía solicitada a Skydropx; esperando confirmación de etiqueta.",
      location: originSnapshot.city,
      occurredAt: new Date(),
      source: "system",
    });

    await shipment.save();
    await this.syncLinkedShopOrderFromShipment(shipment);

    await this.securityAudit.recordEvent({
      requestId: auditCtx.requestId,
      eventType: "SKYDROPX_LABEL_PURCHASED",
      severity: AuditSeverity.INFO,
      clientIp: auditCtx.clientIp,
      method: auditCtx.method,
      path: auditCtx.path,
      statusCode: 201,
      userId: actorId,
      userAgent: auditCtx.userAgent,
      details: {
        shipmentCode: shipment.shipmentCode,
        orderNumber: shipment.orderNumber,
        skydropxShipmentId: shipment.skydropxShipmentId,
        carrierName: shipment.carrierName,
        labelPrice: shipment.labelPrice,
      },
    });

    if (
      config.notifyCustomerOnTrackingChange &&
      shipment.userId &&
      shipment.status === ShipmentStatus.LABEL_READY &&
      shipment.lastNotifiedStatus !== ShipmentStatus.LABEL_READY
    ) {
      shipment.lastNotifiedStatus = ShipmentStatus.LABEL_READY;
      await shipment.save();
      await dispatchRealtimeShipmentNotification(
        {
          notificationsService: this.notificationsService,
          realtimeService: this.realtimeService,
          emailService: this.emailService,
          usersService: this.usersService,
          panelUrl: this.panelUrl,
          logger: this.logger,
        },
        {
          userId: shipment.userId,
          shipmentCode: shipment.shipmentCode,
          orderNumber: shipment.orderNumber,
          status: ShipmentStatus.LABEL_READY,
          carrierDisplayName: shipment.carrierDisplayName,
          trackingNumber: shipment.trackingNumber,
          trackingUrl: shipment.trackingUrl,
          location: originSnapshot.city,
        },
      );
    }

    return this.formatStaffShipmentView(shipment, true);
  }

  private applyMatchedRateMetadata(
    shipment: ShipmentDocument,
    matchedRate?: QuotedRateView | null,
  ): void {
    if (!matchedRate?.serviceName) return;
    shipment.serviceName = matchedRate.serviceName;
    shipment.serviceCode = matchedRate.serviceCode;
    shipment.estimatedDays = matchedRate.days;
    if (matchedRate.days !== null) {
      shipment.estimatedDeliveryAt = new Date(
        Date.now() + matchedRate.days * 24 * 60 * 60 * 1000,
      );
    }
  }

  private applySkydropxUrlsAndStatuses(
    shipment: ShipmentDocument,
    attrs: NonNullable<SkydropxRawShipmentResponse["data"]>["attributes"],
    firstPkg:
      | NonNullable<
          SkydropxRawShipmentResponse["included"]
        >[number]["attributes"]
      | undefined,
    printingFormat?: string,
  ): void {
    const trackingNum =
      attrs?.master_tracking_number ||
      attrs?.tracking_number ||
      firstPkg?.tracking_number ||
      null;
    if (trackingNum) shipment.trackingNumber = trackingNum.trim();

    const safeLabelUrl = sanitizeExternalHttpsUrl(
      firstPkg?.label_url ?? attrs?.label_url,
    );
    if (safeLabelUrl) shipment.labelUrl = safeLabelUrl;

    const safeTrackUrl = sanitizeExternalHttpsUrl(
      firstPkg?.tracking_url_provider ?? attrs?.tracking_url_provider,
    );
    if (safeTrackUrl) shipment.trackingUrl = safeTrackUrl;

    if (attrs?.workflow_status) {
      shipment.skydropxWorkflowStatus = attrs.workflow_status;
    }
    const rawTracking = attrs?.tracking_status ?? firstPkg?.tracking_status;
    if (rawTracking) shipment.skydropxTrackingStatus = rawTracking;
    if (attrs?.error_detail) {
      shipment.errorDetail = String(attrs.error_detail).slice(0, 400);
    }
    const fmt = attrs?.printing_format || printingFormat;
    if (fmt) shipment.printingFormat = fmt;

    const mappedStatus = mapSkydropxStatusToShipmentStatus(
      shipment.skydropxTrackingStatus,
      shipment.skydropxWorkflowStatus,
    );
    shipment.status =
      mappedStatus === ShipmentStatus.LABEL_CREATING &&
      (shipment.labelUrl || shipment.trackingNumber)
        ? ShipmentStatus.LABEL_READY
        : mappedStatus;
    if (shipment.status === ShipmentStatus.DELIVERED && !shipment.deliveredAt) {
      shipment.deliveredAt = new Date();
    }
  }

  private applySkydropxShipmentSnapshot(
    shipment: ShipmentDocument,
    raw: SkydropxRawShipmentResponse,
    matchedRate?: QuotedRateView | null,
    printingFormat?: string,
  ): void {
    const data = raw.data;
    const attrs = data?.attributes;
    const firstPkg = raw.included?.find(
      (inc) =>
        inc.type === "package" ||
        inc.type === "packages" ||
        Boolean(inc.attributes?.label_url) ||
        Boolean(inc.attributes?.tracking_number),
    )?.attributes;

    if (data?.id) shipment.skydropxShipmentId = String(data.id);
    const carrier =
      attrs?.carrier_name || attrs?.carrier || matchedRate?.carrierName || null;
    if (carrier) {
      shipment.carrierName = carrier.toLowerCase();
      shipment.carrierDisplayName =
        matchedRate?.carrierDisplayName ||
        carrier.charAt(0).toUpperCase() + carrier.slice(1);
    }
    this.applyMatchedRateMetadata(shipment, matchedRate);

    const totalNum = Number(attrs?.total ?? Number.NaN);
    if (Number.isFinite(totalNum) && totalNum > 0) {
      shipment.labelPrice = Math.ceil(totalNum);
    } else if (matchedRate?.basePrice) {
      shipment.labelPrice = matchedRate.basePrice;
    }

    this.applySkydropxUrlsAndStatuses(
      shipment,
      attrs,
      firstPkg,
      printingFormat,
    );
  }

  private appendUniqueTrackingEvent(
    shipment: ShipmentDocument,
    event: ShipmentTrackingEventRecord,
  ): boolean {
    const exists = shipment.trackingEvents.some(
      (e) => e.eventId === event.eventId,
    );
    if (exists) return false;
    shipment.trackingEvents.push(event);
    shipment.trackingEvents.sort(
      (a, b) =>
        new Date(b.occurredAt).getTime() - new Date(a.occurredAt).getTime(),
    );
    if (shipment.trackingEvents.length > 100) {
      shipment.trackingEvents = shipment.trackingEvents.slice(0, 100);
    }
    return true;
  }

  private async syncLinkedShopOrderFromShipment(
    shipment: ShipmentDocument,
  ): Promise<void> {
    if (!shipment.orderNumber) return;

    const patch: Record<string, unknown> = {
      shipmentId: String(shipment._id),
      shipmentStatus: shipment.status,
    };
    if (shipment.trackingNumber) patch.trackingNumber = shipment.trackingNumber;
    if (shipment.trackingUrl) patch.trackingUrl = shipment.trackingUrl;
    if (shipment.carrierDisplayName || shipment.carrierName) {
      patch.carrierName = shipment.carrierDisplayName || shipment.carrierName;
    }
    if (shipment.serviceName) patch.carrierServiceName = shipment.serviceName;

    const shouldMarkShipped =
      shipment.status === ShipmentStatus.LABEL_READY ||
      shipment.status === ShipmentStatus.PICKUP_SCHEDULED ||
      shipment.status === ShipmentStatus.PICKED_UP ||
      shipment.status === ShipmentStatus.IN_TRANSIT ||
      shipment.status === ShipmentStatus.OUT_FOR_DELIVERY;

    if (shipment.status === ShipmentStatus.DELIVERED) {
      patch.status = OrderStatus.DELIVERED;
      await this.orderModel.updateOne(
        {
          orderNumber: shipment.orderNumber,
          status: { $in: [OrderStatus.PAID, OrderStatus.SHIPPED] },
        },
        { $set: patch },
      );
      return;
    }

    if (shouldMarkShipped) {
      await this.orderModel.updateOne(
        { orderNumber: shipment.orderNumber, status: OrderStatus.PAID },
        { $set: { ...patch, status: OrderStatus.SHIPPED } },
      );
      await this.orderModel.updateOne(
        {
          orderNumber: shipment.orderNumber,
          status: { $ne: OrderStatus.PAID },
        },
        { $set: patch },
      );
      return;
    }

    await this.orderModel.updateOne(
      { orderNumber: shipment.orderNumber },
      { $set: patch },
    );
  }

  // ── Real-Time Tracking Sync, Webhook & Cron Sweep ───────────────────

  private extractTrackingEventsList(
    rawData:
      | SkydropxRawTrackingEvent[]
      | {
          current_status?: string;
          tracking_events?: SkydropxRawTrackingEvent[];
        },
  ): SkydropxRawTrackingEvent[] {
    if (Array.isArray(rawData)) return rawData;
    if (Array.isArray(rawData.tracking_events)) return rawData.tracking_events;
    return [];
  }

  private ingestPolledTrackingEvents(
    shipment: ShipmentDocument,
    events: SkydropxRawTrackingEvent[],
  ): { latestLocation: string | null; latestDescription: string | null } {
    for (const ev of events) {
      const evStatus =
        ev.status ?? ev.tracking_status ?? ev.attributes?.status ?? null;
      const evDesc =
        ev.description ??
        ev.message ??
        ev.attributes?.description ??
        "Actualización de la transportadora";
      const evLoc = ev.location ?? ev.city ?? ev.attributes?.location ?? null;
      const evDateStr =
        ev.date ??
        ev.datetime ??
        ev.occurred_at ??
        ev.created_at ??
        ev.attributes?.date;
      const evDate = evDateStr ? new Date(evDateStr) : new Date();
      const occurredAt = Number.isNaN(evDate.getTime()) ? new Date() : evDate;
      const mappedEvStatus = mapSkydropxStatusToShipmentStatus(
        evStatus,
        shipment.skydropxWorkflowStatus,
      );
      const hash = createHash("sha256")
        .update(
          `${shipment.trackingNumber}:${occurredAt.toISOString()}:${evDesc}`,
        )
        .digest("hex")
        .slice(0, 16);

      this.appendUniqueTrackingEvent(shipment, {
        eventId: ev.id ? `skx:${ev.id}` : `skx:${hash}`,
        status: mappedEvStatus,
        rawStatus: evStatus,
        description: evDesc.slice(0, 300),
        location: evLoc ? evLoc.slice(0, 120) : null,
        occurredAt,
        source: "skydropx_poll",
      });
    }

    if (shipment.trackingEvents.length === 0) {
      return { latestLocation: null, latestDescription: null };
    }
    const newest = shipment.trackingEvents[0];
    if (!TERMINAL_SHIPMENT_STATUSES.has(shipment.status)) {
      shipment.status = newest.status;
    }
    return {
      latestLocation: newest.location,
      latestDescription: newest.description,
    };
  }

  private async notifyIfShipmentStatusChanged(
    shipment: ShipmentDocument,
    previousStatus: ShipmentStatus,
    location: string | null,
    description: string | null,
  ): Promise<void> {
    const config = await this.skydropxConfig.getOrCreateConfig();
    if (
      !config.notifyCustomerOnTrackingChange ||
      !shipment.userId ||
      shipment.status === previousStatus ||
      shipment.lastNotifiedStatus === shipment.status
    ) {
      return;
    }
    shipment.lastNotifiedStatus = shipment.status;
    await shipment.save();
    await dispatchRealtimeShipmentNotification(
      {
        notificationsService: this.notificationsService,
        realtimeService: this.realtimeService,
        emailService: this.emailService,
        usersService: this.usersService,
        panelUrl: this.panelUrl,
        logger: this.logger,
      },
      {
        userId: shipment.userId,
        shipmentCode: shipment.shipmentCode,
        orderNumber: shipment.orderNumber,
        status: shipment.status,
        carrierDisplayName: shipment.carrierDisplayName,
        trackingNumber: shipment.trackingNumber,
        trackingUrl: shipment.trackingUrl,
        location,
        description,
        estimatedDeliveryAt: shipment.estimatedDeliveryAt,
      },
    );
  }

  private async pollCarrierTrackingForShipment(
    shipment: ShipmentDocument,
  ): Promise<{
    latestLocation: string | null;
    latestDescription: string | null;
  }> {
    if (
      !this.httpClient.isConfigured() ||
      !shipment.carrierName ||
      !shipment.trackingNumber
    ) {
      return { latestLocation: null, latestDescription: null };
    }
    const trackRes = await this.httpClient.trackShipment(
      shipment.carrierName,
      shipment.trackingNumber,
    );
    if (!trackRes.ok || !trackRes.data?.data) {
      return { latestLocation: null, latestDescription: null };
    }
    const rawData = trackRes.data.data;
    if (!Array.isArray(rawData) && rawData.current_status) {
      shipment.skydropxTrackingStatus = rawData.current_status;
      shipment.status = mapSkydropxStatusToShipmentStatus(
        rawData.current_status,
        shipment.skydropxWorkflowStatus,
      );
    }
    return this.ingestPolledTrackingEvents(
      shipment,
      this.extractTrackingEventsList(rawData),
    );
  }

  async syncShipmentTracking(
    shipmentIdOrCode: string,
    enforcedBranchId?: string | null,
  ): Promise<Record<string, unknown>> {
    const shipment = await this.findShipmentByIdOrCode(shipmentIdOrCode);
    if (!shipment) {
      throw new NotFoundException("Envío no encontrado.");
    }
    if (
      enforcedBranchId &&
      shipment.branchId &&
      shipment.branchId !== enforcedBranchId
    ) {
      throw new ForbiddenException(
        "Solo puedes sincronizar envíos de tu sucursal asignada.",
      );
    }

    const previousStatus = shipment.status;
    if (this.httpClient.isConfigured() && shipment.skydropxShipmentId) {
      const shipRes = await this.httpClient.getShipment(
        shipment.skydropxShipmentId,
      );
      if (shipRes.ok) {
        this.applySkydropxShipmentSnapshot(shipment, shipRes.data);
      }
    }

    const { latestLocation, latestDescription } =
      await this.pollCarrierTrackingForShipment(shipment);

    if (shipment.status === ShipmentStatus.DELIVERED && !shipment.deliveredAt) {
      shipment.deliveredAt = new Date();
    }
    shipment.lastTrackingSyncAt = new Date();
    await shipment.save();
    await this.syncLinkedShopOrderFromShipment(shipment);
    await this.notifyIfShipmentStatusChanged(
      shipment,
      previousStatus,
      latestLocation,
      latestDescription,
    );

    return this.formatStaffShipmentView(shipment, false);
  }

  private async findShipmentForWebhook(
    parsed: ReturnType<typeof extractSkydropxWebhookEvent>,
  ): Promise<ShipmentDocument | null> {
    const orFilters: Record<string, unknown>[] = [];
    if (parsed.skydropxShipmentId) {
      orFilters.push({ skydropxShipmentId: parsed.skydropxShipmentId });
    }
    if (parsed.trackingNumber) {
      orFilters.push({ trackingNumber: parsed.trackingNumber });
    }
    if (parsed.skydropxOrderId) {
      orFilters.push({ skydropxOrderId: parsed.skydropxOrderId });
    }
    if (orFilters.length === 0) return null;
    return this.shipmentModel.findOne({ $or: orFilters });
  }

  private applyParsedWebhookToShipment(
    shipment: ShipmentDocument,
    parsed: ReturnType<typeof extractSkydropxWebhookEvent>,
    dedupHash: string,
  ): void {
    if (parsed.trackingNumber && !shipment.trackingNumber) {
      shipment.trackingNumber = parsed.trackingNumber;
    }
    if (parsed.labelUrl) shipment.labelUrl = parsed.labelUrl;
    if (parsed.trackingUrl) shipment.trackingUrl = parsed.trackingUrl;
    if (parsed.workflowStatus) {
      shipment.skydropxWorkflowStatus = parsed.workflowStatus;
    }
    if (parsed.trackingStatus) {
      shipment.skydropxTrackingStatus = parsed.trackingStatus;
    }

    const nextStatus = mapSkydropxStatusToShipmentStatus(
      parsed.trackingStatus ?? shipment.skydropxTrackingStatus,
      parsed.workflowStatus ?? shipment.skydropxWorkflowStatus,
    );
    if (!TERMINAL_SHIPMENT_STATUSES.has(shipment.status)) {
      shipment.status = nextStatus;
    }
    if (shipment.status === ShipmentStatus.DELIVERED && !shipment.deliveredAt) {
      shipment.deliveredAt = parsed.occurredAt;
    }
    if (shipment.status === ShipmentStatus.CANCELLED && !shipment.cancelledAt) {
      shipment.cancelledAt = parsed.occurredAt;
    }

    const fallbackStatusLabel =
      parsed.trackingStatus || parsed.workflowStatus || shipment.status;
    this.appendUniqueTrackingEvent(shipment, {
      eventId: `wh:${dedupHash.slice(0, 20)}`,
      status: shipment.status,
      rawStatus: parsed.trackingStatus ?? parsed.workflowStatus,
      description: (
        parsed.description ||
        `Actualización automática Skydropx (${fallbackStatusLabel})`
      ).slice(0, 300),
      location: parsed.location ? parsed.location.slice(0, 120) : null,
      occurredAt: parsed.occurredAt,
      source: "skydropx_webhook",
    });
    shipment.lastTrackingSyncAt = new Date();
  }

  async processWebhookEvent(
    rawBody: Buffer | string,
    payload: Record<string, unknown>,
  ): Promise<{
    handled: boolean;
    deduplicated?: boolean;
    shipmentCode?: string;
  }> {
    const dedupHash = computeWebhookDedupHash(rawBody);
    const dedupKey = `skydropx:wh:dedup:${dedupHash}`;

    if (this.kvCache) {
      const seen = await this.kvCache
        .get<boolean>(dedupKey, true)
        .catch(() => false);
      if (seen) return { handled: true, deduplicated: true };
      await this.kvCache
        .set(dedupKey, true, WEBHOOK_DEDUP_TTL_SECONDS, true)
        .catch(() => {});
    }

    try {
      const parsed = extractSkydropxWebhookEvent(payload);
      const shipment = await this.findShipmentForWebhook(parsed);
      if (!shipment) {
        this.logger.debug(
          `Skydropx webhook for untracked shipment (event=${sanitizeForLog(parsed.eventType)})`,
        );
        return { handled: false };
      }

      const previousStatus = shipment.status;
      this.applyParsedWebhookToShipment(shipment, parsed, dedupHash);
      await shipment.save();
      await this.syncLinkedShopOrderFromShipment(shipment);
      await this.notifyIfShipmentStatusChanged(
        shipment,
        previousStatus,
        parsed.location,
        parsed.description,
      );

      return { handled: true, shipmentCode: shipment.shipmentCode };
    } catch (err) {
      if (this.kvCache) {
        await this.kvCache.delete(dedupKey, true).catch(() => {});
      }
      throw err;
    }
  }

  async sweepActiveShipments(): Promise<{ checked: number; updated: number }> {
    const config = await this.skydropxConfig.getOrCreateConfig();
    if (!config.enabled || !this.httpClient.isConfigured()) {
      return { checked: 0, updated: 0 };
    }

    const now = Date.now();
    const staleCutoff = new Date(now - TRACKING_SWEEP_STALE_MS);
    const creatingCutoff = new Date(now - LABEL_CREATING_POLL_MS);

    const candidates = await this.shipmentModel
      .find({
        skydropxShipmentId: { $ne: null },
        $or: [
          {
            status: ShipmentStatus.LABEL_CREATING,
            $or: [
              { lastTrackingSyncAt: null },
              { lastTrackingSyncAt: { $lte: creatingCutoff } },
            ],
          },
          {
            status: {
              $in: [
                ShipmentStatus.LABEL_READY,
                ShipmentStatus.PICKUP_SCHEDULED,
                ShipmentStatus.PICKED_UP,
                ShipmentStatus.IN_TRANSIT,
                ShipmentStatus.OUT_FOR_DELIVERY,
                ShipmentStatus.EXCEPTION,
              ],
            },
            $or: [
              { lastTrackingSyncAt: null },
              { lastTrackingSyncAt: { $lte: staleCutoff } },
            ],
          },
        ],
      })
      .sort({ lastTrackingSyncAt: 1 })
      .limit(20)
      .lean();

    let updated = 0;
    for (const item of candidates) {
      const before = item.status;
      try {
        const res = await this.syncShipmentTracking(String(item._id));
        if (res.status !== before) {
          updated += 1;
        }
      } catch (err: unknown) {
        this.logger.warn(
          `Tracking sweep failed for ${sanitizeForLog(item.shipmentCode)}: ${sanitizeForLog(err instanceof Error ? err.message : String(err))}`,
        );
      }
    }

    return { checked: candidates.length, updated };
  }

  // ── Pickups, Cancellations, PDF Labels & Notes ──────────────────────

  async getPickupCoverage(
    shipmentIdOrCode: string,
    enforcedBranchId: string | null,
  ): Promise<Record<string, unknown>> {
    await this.skydropxConfig.assertOperational();
    const shipment = await this.findShipmentByIdOrCode(shipmentIdOrCode);
    if (!shipment) throw new NotFoundException("Envío no encontrado.");
    if (
      enforcedBranchId &&
      shipment.branchId &&
      shipment.branchId !== enforcedBranchId
    ) {
      throw new ForbiddenException("Envío fuera de tu sucursal asignada.");
    }
    if (!shipment.skydropxShipmentId) {
      throw new BadRequestException(
        "El envío todavía no tiene una guía Skydropx emitida.",
      );
    }

    const res = await this.httpClient.getPickupCoverage(
      shipment.skydropxShipmentId,
    );
    if (!res.ok) {
      throw new BadRequestException(res.message);
    }
    return {
      shipmentCode: shipment.shipmentCode,
      skydropxShipmentId: shipment.skydropxShipmentId,
      coverage: res.data,
    };
  }

  async schedulePickup(
    shipmentIdOrCode: string,
    dto: SchedulePickupDto,
    actorId: string,
    enforcedBranchId: string | null,
    auditCtx: SkydropxAuditContext,
  ): Promise<Record<string, unknown>> {
    if (!dto.confirmSchedule) {
      throw new BadRequestException(
        "Debes confirmar explícitamente la programación de recolección (confirmSchedule: true).",
      );
    }
    await this.skydropxConfig.assertOperational();
    const shipment = await this.findShipmentByIdOrCode(shipmentIdOrCode);
    if (!shipment) throw new NotFoundException("Envío no encontrado.");
    if (
      enforcedBranchId &&
      shipment.branchId &&
      shipment.branchId !== enforcedBranchId
    ) {
      throw new ForbiddenException("Envío fuera de tu sucursal asignada.");
    }
    if (!shipment.skydropxShipmentId) {
      throw new BadRequestException(
        "El envío no tiene una guía Skydropx emitida para programar recolección.",
      );
    }

    const res = await this.httpClient.schedulePickup({
      reference_shipment_id: shipment.skydropxShipmentId,
      scheduled_from: dto.scheduledFrom,
      scheduled_to: dto.scheduledTo,
      packages: dto.packages ?? 1,
      total_weight: dto.totalWeight ?? shipment.parcel?.weightKg ?? 1,
      include_manifest: Boolean(dto.includeManifest),
    });
    if (!res.ok) {
      throw new BadRequestException(res.message);
    }

    const pickupData = (res.data?.data ?? res.data) as Record<string, unknown>;
    shipment.skydropxPickupId =
      typeof pickupData?.id === "string"
        ? pickupData.id
        : shipment.skydropxPickupId;
    shipment.pickupScheduledFrom = new Date(dto.scheduledFrom);
    shipment.pickupScheduledTo = new Date(dto.scheduledTo);
    shipment.pickupStatus = "scheduled";
    if (shipment.status === ShipmentStatus.LABEL_READY) {
      shipment.status = ShipmentStatus.PICKUP_SCHEDULED;
    }
    shipment.updatedBy = actorId;
    this.appendUniqueTrackingEvent(shipment, {
      eventId: `pickup:${shipment.skydropxPickupId ?? Date.now()}`,
      status: shipment.status,
      rawStatus: "pickup_scheduled",
      description: `Recolección programada con ${shipment.carrierDisplayName || "transportadora"}.`,
      location: shipment.originSnapshot?.city ?? null,
      occurredAt: new Date(),
      source: "staff_manual",
    });
    await shipment.save();

    await this.securityAudit.recordEvent({
      requestId: auditCtx.requestId,
      eventType: "SKYDROPX_PICKUP_SCHEDULED",
      severity: AuditSeverity.INFO,
      clientIp: auditCtx.clientIp,
      method: auditCtx.method,
      path: auditCtx.path,
      statusCode: 200,
      userId: actorId,
      userAgent: auditCtx.userAgent,
      details: {
        shipmentCode: shipment.shipmentCode,
        pickupId: shipment.skydropxPickupId,
      },
    });

    return this.formatStaffShipmentView(shipment, true);
  }

  async cancelShipment(
    shipmentIdOrCode: string,
    dto: CancelShipmentDto,
    actorId: string,
    enforcedBranchId: string | null,
    auditCtx: SkydropxAuditContext,
  ): Promise<Record<string, unknown>> {
    if (!dto.confirmCancel) {
      throw new BadRequestException(
        "Debes confirmar explícitamente la cancelación de la guía (confirmCancel: true).",
      );
    }
    await this.skydropxConfig.assertOperational();
    const shipment = await this.findShipmentByIdOrCode(shipmentIdOrCode);
    if (!shipment) throw new NotFoundException("Envío no encontrado.");
    if (
      enforcedBranchId &&
      shipment.branchId &&
      shipment.branchId !== enforcedBranchId
    ) {
      throw new ForbiddenException("Envío fuera de tu sucursal asignada.");
    }
    if (shipment.status === ShipmentStatus.CANCELLED) {
      return this.formatStaffShipmentView(shipment, true);
    }
    if (
      shipment.status === ShipmentStatus.DELIVERED ||
      shipment.status === ShipmentStatus.IN_TRANSIT ||
      shipment.status === ShipmentStatus.OUT_FOR_DELIVERY
    ) {
      throw new BadRequestException(
        `No es posible cancelar una guía en estado ${shipment.status}.`,
      );
    }

    if (shipment.skydropxShipmentId) {
      const cancelRes = await this.httpClient.cancelShipment(
        shipment.skydropxShipmentId,
        dto.reason.trim(),
        `bskmt-cancel-${shipment.shipmentCode}`,
      );
      if (!cancelRes.ok) {
        throw new BadRequestException(cancelRes.message);
      }
    }

    shipment.status = ShipmentStatus.CANCELLED;
    shipment.cancelledAt = new Date();
    shipment.cancellationReason = dto.reason.trim();
    shipment.updatedBy = actorId;
    this.appendUniqueTrackingEvent(shipment, {
      eventId: `cancel:${shipment.shipmentCode}:${Date.now()}`,
      status: ShipmentStatus.CANCELLED,
      rawStatus: "cancelled",
      description: `Guía cancelada por logística: ${dto.reason.trim()}`,
      location: shipment.originSnapshot?.city ?? null,
      occurredAt: new Date(),
      source: "staff_manual",
    });
    await shipment.save();
    await this.syncLinkedShopOrderFromShipment(shipment);

    await this.securityAudit.recordEvent({
      requestId: auditCtx.requestId,
      eventType: "SKYDROPX_SHIPMENT_CANCELLED",
      severity: AuditSeverity.WARN,
      clientIp: auditCtx.clientIp,
      method: auditCtx.method,
      path: auditCtx.path,
      statusCode: 200,
      userId: actorId,
      userAgent: auditCtx.userAgent,
      details: {
        shipmentCode: shipment.shipmentCode,
        orderNumber: shipment.orderNumber,
        skydropxShipmentId: shipment.skydropxShipmentId,
      },
    });

    if (shipment.userId) {
      await dispatchRealtimeShipmentNotification(
        {
          notificationsService: this.notificationsService,
          realtimeService: this.realtimeService,
          emailService: this.emailService,
          usersService: this.usersService,
          panelUrl: this.panelUrl,
          logger: this.logger,
        },
        {
          userId: shipment.userId,
          shipmentCode: shipment.shipmentCode,
          orderNumber: shipment.orderNumber,
          status: ShipmentStatus.CANCELLED,
          carrierDisplayName: shipment.carrierDisplayName,
          trackingNumber: shipment.trackingNumber,
        },
      );
    }

    return this.formatStaffShipmentView(shipment, true);
  }

  async getLabelPdfBuffer(
    shipmentIdOrCode: string,
    enforcedBranchId: string | null,
  ): Promise<{ buffer: Buffer; filename: string }> {
    const shipment = await this.findShipmentByIdOrCode(shipmentIdOrCode);
    if (!shipment) throw new NotFoundException("Envío no encontrado.");
    if (
      enforcedBranchId &&
      shipment.branchId &&
      shipment.branchId !== enforcedBranchId
    ) {
      throw new ForbiddenException("Envío fuera de tu sucursal asignada.");
    }

    // If label is still generating, try a live refresh once
    if (
      !shipment.labelUrl &&
      shipment.skydropxShipmentId &&
      this.httpClient.isConfigured()
    ) {
      const fresh = await this.httpClient.getShipment(
        shipment.skydropxShipmentId,
      );
      if (fresh.ok) {
        this.applySkydropxShipmentSnapshot(shipment, fresh.data);
        await shipment.save();
      }
    }

    if (!shipment.labelUrl) {
      throw new NotFoundException(
        "La etiqueta PDF todavía no está disponible en Skydropx. Intenta actualizar el estado en unos segundos.",
      );
    }

    const dl = await this.httpClient.downloadLabelPdf(shipment.labelUrl);
    if (!dl.ok) {
      throw new BadRequestException(dl.message);
    }

    const safeFileRef = (
      shipment.trackingNumber || shipment.shipmentCode
    ).replace(/[^A-Za-z0-9_-]/g, "");
    return {
      buffer: dl.buffer,
      filename: `guia-bskmt-${safeFileRef}.pdf`,
    };
  }

  async addInternalNote(
    shipmentIdOrCode: string,
    note: string,
    authorId: string,
    authorName: string,
    enforcedBranchId: string | null,
  ): Promise<Record<string, unknown>> {
    const shipment = await this.findShipmentByIdOrCode(shipmentIdOrCode);
    if (!shipment) throw new NotFoundException("Envío no encontrado.");
    if (
      enforcedBranchId &&
      shipment.branchId &&
      shipment.branchId !== enforcedBranchId
    ) {
      throw new ForbiddenException("Envío fuera de tu sucursal asignada.");
    }
    shipment.internalNotes.push({
      note: note.trim().slice(0, 1000),
      authorId,
      authorName: authorName.slice(0, 80),
      createdAt: new Date(),
    });
    await shipment.save();
    return this.formatStaffShipmentView(shipment, true);
  }

  // ── Queries (Member, Staff, Admin & Catalogs) ───────────────────────

  async lookupPostalCode(postalCode: string): Promise<{
    postalCode: string;
    results: Array<{
      place: string;
      department: string;
      city: string;
      postalCode: string;
    }>;
  }> {
    const clean = postalCode.replace(/\D/g, "");
    if (!/^\d{5,8}$/.test(clean)) {
      throw new BadRequestException(
        "Código postal inválido. En Colombia ingresa los 6 dígitos 4-72 (ej: 110431, 050001).",
      );
    }
    if (!this.httpClient.isConfigured()) {
      return { postalCode: clean, results: [] };
    }
    const res = await this.httpClient.lookupPostalCode(clean, "CO");
    if (!res.ok || !Array.isArray(res.data?.data)) {
      return { postalCode: clean, results: [] };
    }
    return {
      postalCode: clean,
      results: res.data.data.map((entry) => ({
        place: entry.display_name || entry.place || entry.area_level2 || clean,
        department: entry.area_level1 || "",
        city: entry.area_level2 || entry.place || "",
        postalCode: entry.postal_code || clean,
      })),
    };
  }

  async listCatalogPackagings(query?: string) {
    if (!this.httpClient.isConfigured()) {
      return {
        items: [
          { code: "4G", name: "Caja de cartón" },
          { code: "4H2", name: "Caja de plástico rígido" },
          { code: "5H4", name: "Bolsa de película de plástico" },
        ],
        source: "fallback_defaults",
      };
    }
    const res = await this.httpClient.listPackagings(query);
    return {
      items: res.ok && Array.isArray(res.data?.data) ? res.data.data : [],
      source: "skydropx",
    };
  }

  async listCatalogConsignmentNotes(query?: string) {
    if (!this.httpClient.isConfigured()) {
      return {
        items: [
          { consignment_note: "53101800", description: "Abrigos y chaquetas" },
          { consignment_note: "53102516", description: "Gorras" },
          { consignment_note: "46181500", description: "Ropa de seguridad" },
        ],
        source: "fallback_defaults",
      };
    }
    const res = await this.httpClient.listConsignmentNotes(query);
    return {
      items: res.ok && Array.isArray(res.data?.data) ? res.data.data : [],
      source: "skydropx",
    };
  }

  async listCarrierServices() {
    if (!this.httpClient.isConfigured()) {
      return { items: [], configured: false };
    }
    const res = await this.httpClient.listCarrierServices();
    return {
      items: res.ok && Array.isArray(res.data?.data) ? res.data.data : [],
      configured: true,
    };
  }

  async getMemberShipments(userId: string) {
    const shipments = await this.shipmentModel
      .find({ userId })
      .sort({ createdAt: -1 })
      .limit(100)
      .lean();
    return {
      shipments: shipments.map((s) => this.formatMemberShipmentView(s)),
    };
  }

  async getMemberShipmentDetail(userId: string, reference: string) {
    const cleanRef = reference.trim();
    const shipment = await this.shipmentModel
      .findOne({
        userId,
        $or: [
          { shipmentCode: cleanRef },
          { orderNumber: cleanRef },
          { trackingNumber: cleanRef },
        ],
      })
      .lean();

    if (!shipment) {
      // Fallback: check if the user owns a Shop Order that hasn't generated a Shipment yet
      const order = await this.orderModel
        .findOne({ userId, orderNumber: cleanRef })
        .lean();
      if (!order) {
        throw new NotFoundException("Envío o pedido no encontrado.");
      }
      let fallbackStatus = ShipmentStatus.ORDER_SYNCED;
      if (order.status === OrderStatus.DELIVERED) {
        fallbackStatus = ShipmentStatus.DELIVERED;
      } else if (order.status === OrderStatus.SHIPPED) {
        fallbackStatus = ShipmentStatus.IN_TRANSIT;
      } else if (order.status === OrderStatus.CANCELLED) {
        fallbackStatus = ShipmentStatus.CANCELLED;
      }
      return {
        shipment: {
          shipmentCode: order.orderNumber,
          sourceType: ShipmentSourceType.SHOP_ORDER,
          orderNumber: order.orderNumber,
          status: fallbackStatus,
          fulfillmentType:
            order.fulfillmentType ?? OrderFulfillmentType.SHIPPING,
          carrierName: order.carrierName ?? null,
          carrierDisplayName: order.carrierName ?? null,
          serviceName: order.carrierServiceName ?? null,
          trackingNumber: order.trackingNumber ?? null,
          trackingUrl: order.trackingUrl ?? null,
          estimatedDays: order.estimatedDeliveryDays ?? null,
          estimatedDeliveryAt: null,
          quotedPrice: order.shippingCost ?? 0,
          recipientSummary: order.shippingDestination
            ? {
                maskedName: maskRecipientName(
                  order.shippingDestination.recipientName || "Miembro BSK",
                ),
                city: order.shippingDestination.city || "",
                department: order.shippingDestination.department || "",
                postalCode: order.shippingDestination.postalCode || "",
                countryCode: order.shippingDestination.countryCode || "CO",
              }
            : null,
          originCity: order.branchName ?? "Bogotá D.C.",
          trackingEvents: [],
          lastTrackingSyncAt: null,
          createdAt:
            (order as unknown as { createdAt?: Date }).createdAt ?? null,
          updatedAt:
            (order as unknown as { updatedAt?: Date }).updatedAt ?? null,
        },
      };
    }

    return { shipment: this.formatMemberShipmentView(shipment) };
  }

  async refreshMemberShipment(userId: string, reference: string) {
    const cleanRef = reference.trim();
    const shipment = await this.shipmentModel.findOne({
      userId,
      $or: [{ shipmentCode: cleanRef }, { orderNumber: cleanRef }],
    });
    if (!shipment) {
      return this.getMemberShipmentDetail(userId, cleanRef);
    }
    await this.syncShipmentTracking(String(shipment._id));
    return this.getMemberShipmentDetail(userId, cleanRef);
  }

  async listStaffShipments(
    filters: {
      status?: unknown;
      sourceType?: unknown;
      branchId?: unknown;
      search?: unknown;
      page?: unknown;
      limit?: unknown;
    },
    enforcedBranchId: string | null,
  ) {
    const query: Record<string, unknown> = {};
    const statusStr = ensureString(filters.status)?.trim().toUpperCase();
    if (
      statusStr &&
      Object.values(ShipmentStatus).includes(statusStr as ShipmentStatus)
    ) {
      query.status = statusStr;
    }

    const sourceStr = ensureString(filters.sourceType)?.trim().toUpperCase();
    if (
      sourceStr &&
      Object.values(ShipmentSourceType).includes(
        sourceStr as ShipmentSourceType,
      )
    ) {
      query.sourceType = sourceStr;
    }

    const branchStr = ensureString(filters.branchId)?.trim();
    if (enforcedBranchId) {
      if (branchStr && branchStr !== enforcedBranchId) {
        throw new ForbiddenException(
          "Solo puedes consultar envíos de tu sucursal asignada.",
        );
      }
      query.branchId = enforcedBranchId;
    } else if (branchStr) {
      query.branchId = branchStr;
    }

    const searchStr = ensureString(filters.search)?.trim();
    if (searchStr && /^[A-Za-z0-9._\-\s]{2,64}$/.test(searchStr)) {
      const escaped = searchStr.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
      const rx = new RegExp(escaped, "i");
      query.$or = [
        { shipmentCode: rx },
        { orderNumber: rx },
        { trackingNumber: rx },
        { carrierDisplayName: rx },
        { "recipientSummary.city": rx },
      ];
    }

    const page = parsePositiveInt(
      typeof filters.page === "string" || typeof filters.page === "number"
        ? filters.page
        : 1,
      1,
      1000,
    );
    const limit = parsePositiveInt(
      typeof filters.limit === "string" || typeof filters.limit === "number"
        ? filters.limit
        : 50,
      50,
      100,
    );
    const skip = (page - 1) * limit;

    const [items, total] = await Promise.all([
      this.shipmentModel
        .find(query)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      this.shipmentModel.countDocuments(query),
    ]);

    return {
      items: items.map((s) => this.formatStaffShipmentView(s, false)),
      total,
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    };
  }

  async getStaffShipmentDetail(
    shipmentIdOrCode: string,
    enforcedBranchId: string | null,
  ) {
    const shipment = await this.findShipmentByIdOrCode(shipmentIdOrCode);
    if (!shipment) throw new NotFoundException("Envío no encontrado.");
    if (
      enforcedBranchId &&
      shipment.branchId &&
      shipment.branchId !== enforcedBranchId
    ) {
      throw new ForbiddenException("Envío fuera de tu sucursal asignada.");
    }
    return this.formatStaffShipmentView(shipment, true);
  }

  async getAdminMetrics() {
    const [
      total,
      pendingLabel,
      inTransit,
      outForDelivery,
      delivered,
      exceptions,
      cancelled,
      bySource,
    ] = await Promise.all([
      this.shipmentModel.countDocuments(),
      this.shipmentModel.countDocuments({
        status: {
          $in: [
            ShipmentStatus.QUOTE_PENDING,
            ShipmentStatus.ORDER_SYNCED,
            ShipmentStatus.LABEL_CREATING,
          ],
        },
      }),
      this.shipmentModel.countDocuments({
        status: {
          $in: [
            ShipmentStatus.LABEL_READY,
            ShipmentStatus.PICKUP_SCHEDULED,
            ShipmentStatus.PICKED_UP,
            ShipmentStatus.IN_TRANSIT,
          ],
        },
      }),
      this.shipmentModel.countDocuments({
        status: ShipmentStatus.OUT_FOR_DELIVERY,
      }),
      this.shipmentModel.countDocuments({ status: ShipmentStatus.DELIVERED }),
      this.shipmentModel.countDocuments({
        status: { $in: [ShipmentStatus.EXCEPTION, ShipmentStatus.ERROR] },
      }),
      this.shipmentModel.countDocuments({
        status: { $in: [ShipmentStatus.CANCELLED, ShipmentStatus.RETURNED] },
      }),
      this.shipmentModel.aggregate<{ _id: string; count: number }>([
        { $group: { _id: "$sourceType", count: { $sum: 1 } } },
      ]),
    ]);

    const status = await this.skydropxConfig.getPublicStatus();
    let wallet: { balance: number; currency: string } | null = null;
    if (this.httpClient.isConfigured()) {
      const creditsRes = await this.httpClient.getCredits();
      if (creditsRes.ok && creditsRes.data?.data) {
        wallet = {
          balance: Number(creditsRes.data.data.balance ?? 0),
          currency: creditsRes.data.data.currency ?? "COP",
        };
      }
    }

    return {
      total,
      pendingLabel,
      inTransit,
      outForDelivery,
      delivered,
      exceptions,
      cancelled,
      bySource: Object.fromEntries(bySource.map((r) => [r._id, r.count])),
      skydropxAvailable: status.available,
      skydropxEnvironment: status.environment,
      wallet,
    };
  }

  /**
   * Emits a real-time notification when staff manually updates order status/dispatch/pickup
   * (e.g., via GestionTiendaController or AdminShopService), keeping members informed in real time.
   */
  async notifyManualOrderTransition(params: {
    userId: string;
    orderNumber: string;
    status: OrderStatus;
    trackingNumber?: string | null;
    isPickup?: boolean;
  }): Promise<void> {
    let mapped: ShipmentStatus | null = null;
    if (params.status === OrderStatus.SHIPPED) {
      mapped = ShipmentStatus.LABEL_READY;
    } else if (params.status === OrderStatus.DELIVERED) {
      mapped = ShipmentStatus.DELIVERED;
    } else if (params.status === OrderStatus.CANCELLED) {
      mapped = ShipmentStatus.CANCELLED;
    }
    if (!mapped) return;

    // Also update linked shipment if one exists
    await this.shipmentModel
      .updateOne(
        { orderNumber: params.orderNumber },
        {
          $set: {
            status: mapped,
            ...(params.trackingNumber
              ? { trackingNumber: params.trackingNumber }
              : {}),
            ...(mapped === ShipmentStatus.DELIVERED
              ? { deliveredAt: new Date() }
              : {}),
          },
        },
      )
      .catch(() => {});

    await dispatchRealtimeShipmentNotification(
      {
        notificationsService: this.notificationsService,
        realtimeService: this.realtimeService,
        emailService: this.emailService,
        usersService: this.usersService,
        panelUrl: this.panelUrl,
        logger: this.logger,
      },
      {
        userId: params.userId,
        shipmentCode: params.orderNumber,
        orderNumber: params.orderNumber,
        status: mapped,
        carrierDisplayName: params.isPickup ? "Recogida en Sede BSKMT" : null,
        trackingNumber: params.trackingNumber ?? null,
      },
    );
  }

  private async findShipmentByIdOrCode(
    idOrCode: string,
  ): Promise<ShipmentDocument | null> {
    const clean = idOrCode.trim();
    if (/^[0-9a-fA-F]{24}$/.test(clean)) {
      const byId = await this.shipmentModel.findById(clean);
      if (byId) return byId;
    }
    return this.shipmentModel.findOne({
      $or: [{ shipmentCode: clean }, { orderNumber: clean }],
    });
  }

  /**
   * Member-safe projection: NEVER returns internalNotes, labelUrl, or raw encrypted blobs.
   */
  private formatMemberShipmentView(s: Shipment) {
    return {
      shipmentCode: s.shipmentCode,
      sourceType: s.sourceType,
      orderNumber: s.orderNumber,
      relatedReference: s.relatedReference,
      status: s.status,
      carrierName: s.carrierName,
      carrierDisplayName: s.carrierDisplayName,
      serviceName: s.serviceName,
      trackingNumber: s.trackingNumber,
      trackingUrl: s.trackingUrl,
      estimatedDays: s.estimatedDays,
      estimatedDeliveryAt: s.estimatedDeliveryAt,
      quotedPrice: s.quotedPrice,
      currency: s.currency,
      recipientSummary: s.recipientSummary,
      originCity: s.originSnapshot?.city ?? "Bogotá D.C.",
      originBranchName: s.branchName ?? s.originSnapshot?.branchName ?? null,
      parcel: s.parcel
        ? {
            weightKg: s.parcel.weightKg,
            itemsCount: s.parcel.itemsCount,
            packageContent: s.parcel.packageContent,
          }
        : null,
      trackingEvents: s.trackingEvents ?? [],
      lastTrackingSyncAt: s.lastTrackingSyncAt,
      deliveredAt: s.deliveredAt,
      createdAt: s.createdAt ?? null,
      updatedAt: s.updatedAt ?? null,
    };
  }

  /**
   * Staff/Admin projection: decrypts full recipient PII ONLY on detail views for active/non-cancelled
   * shipments (NIST CSF 2.0 PR.DS-01 PII minimization).
   */
  private formatStaffShipmentView(
    s: ShipmentDocument | Shipment,
    includeDetailPii: boolean,
  ): Record<string, unknown> {
    const plain =
      typeof (s as ShipmentDocument).toObject === "function"
        ? ((s as ShipmentDocument).toObject() as Shipment & {
            _id?: string | { toHexString?: () => string };
          })
        : (s as Shipment & {
            _id?: string | { toHexString?: () => string };
          });

    let resolvedId = "";
    if (typeof plain._id === "string") {
      resolvedId = plain._id;
    } else if (typeof plain._id?.toHexString === "function") {
      resolvedId = plain._id.toHexString();
    }

    const canDecryptDestination =
      includeDetailPii &&
      Boolean(plain.recipientPiiEncrypted) &&
      plain.status !== ShipmentStatus.CANCELLED;

    const destination = canDecryptDestination
      ? decryptSensitiveField<StructuredShippingAddress>(
          plain.recipientPiiEncrypted,
        )
      : null;

    return {
      _id: resolvedId,
      shipmentCode: plain.shipmentCode,
      sourceType: plain.sourceType,
      orderNumber: plain.orderNumber,
      orderId: plain.orderId,
      relatedReference: plain.relatedReference,
      userId: plain.userId,
      branchId: plain.branchId,
      branchCode: plain.branchCode,
      branchName: plain.branchName,
      skydropxQuotationId: plain.skydropxQuotationId,
      skydropxRateId: plain.skydropxRateId,
      skydropxOrderId: plain.skydropxOrderId,
      skydropxShipmentId: plain.skydropxShipmentId,
      skydropxPickupId: plain.skydropxPickupId,
      carrierName: plain.carrierName,
      carrierDisplayName: plain.carrierDisplayName,
      serviceName: plain.serviceName,
      serviceCode: plain.serviceCode,
      currency: plain.currency,
      quotedPrice: plain.quotedPrice,
      labelPrice: plain.labelPrice,
      estimatedDays: plain.estimatedDays,
      estimatedDeliveryAt: plain.estimatedDeliveryAt,
      status: plain.status,
      skydropxWorkflowStatus: plain.skydropxWorkflowStatus,
      skydropxTrackingStatus: plain.skydropxTrackingStatus,
      trackingNumber: plain.trackingNumber,
      trackingUrl: plain.trackingUrl,
      hasLabelPdf: Boolean(plain.labelUrl),
      printingFormat: plain.printingFormat,
      errorDetail: plain.errorDetail,
      recipientSummary: plain.recipientSummary,
      ...(includeDetailPii ? { destination } : {}),
      originSnapshot: plain.originSnapshot,
      parcel: plain.parcel,
      trackingEvents: plain.trackingEvents ?? [],
      lastTrackingSyncAt: plain.lastTrackingSyncAt,
      deliveredAt: plain.deliveredAt,
      cancelledAt: plain.cancelledAt,
      cancellationReason: plain.cancellationReason,
      pickupScheduledFrom: plain.pickupScheduledFrom,
      pickupScheduledTo: plain.pickupScheduledTo,
      pickupStatus: plain.pickupStatus,
      internalNotes: includeDetailPii ? (plain.internalNotes ?? []) : [],
      createdAt: plain.createdAt ?? null,
      updatedAt: plain.updatedAt ?? null,
    };
  }
}
