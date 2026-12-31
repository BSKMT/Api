import { BadRequestException, ConflictException } from "@nestjs/common";
import { computeCartQuoteFingerprint } from "./logistics-parcel.helpers";
import type {
  CheckoutRateValidationContext,
  ClaimOrVerifyCheckoutShippingInput,
  LogisticsDeps,
  VerifiedCheckoutRate,
} from "./logistics-context.types";

function assertQuotePostalCodeMatch(
  quotePostalCode: string | null | undefined,
  destinationPostalCode: string | null | undefined,
  requirePostalMatch: boolean | undefined,
): void {
  const cleanDest = destinationPostalCode
    ? destinationPostalCode.replace(/\D/g, "")
    : "";
  if (requirePostalMatch && quotePostalCode && !cleanDest) {
    throw new BadRequestException(
      "Debes indicar el código postal de entrega correspondiente a la cotización seleccionada.",
    );
  }
  if (cleanDest && cleanDest !== quotePostalCode) {
    throw new BadRequestException(
      "El código postal de entrega no coincide con la cotización seleccionada. Vuelve a cotizar el envío.",
    );
  }
}

function assertQuoteCartIntegrity(
  quote: {
    cartFingerprint?: string | null;
    itemsSubtotal?: number | null;
  },
  checkoutContext?: CheckoutRateValidationContext,
): void {
  if (
    !checkoutContext?.items ||
    checkoutContext.items.length === 0 ||
    typeof checkoutContext.itemsSubtotal !== "number"
  ) {
    return;
  }
  const expectedFp = computeCartQuoteFingerprint(
    checkoutContext.items,
    checkoutContext.itemsSubtotal,
  );
  const subtotalMismatch =
    typeof quote.itemsSubtotal === "number" &&
    quote.itemsSubtotal !== Math.round(checkoutContext.itemsSubtotal);
  if (
    !quote.cartFingerprint ||
    quote.cartFingerprint !== expectedFp ||
    subtotalMismatch
  ) {
    throw new BadRequestException(
      "El carrito cambió respecto a la cotización de envío. Vuelve a cotizar antes de confirmar el pedido.",
    );
  }
}

async function assertRateMatchesPickupPolicy(
  deps: Partial<Pick<LogisticsDeps, "skydropxConfig">>,
  rate: { pickup?: boolean; pickupAutomatic?: boolean },
): Promise<void> {
  if (typeof deps.skydropxConfig?.getOrCreateConfig !== "function") {
    return;
  }
  const config = await deps.skydropxConfig.getOrCreateConfig();
  if (
    config.requirePickupOnly !== false &&
    !rate.pickup &&
    !rate.pickupAutomatic
  ) {
    throw new BadRequestException(
      "La tarifa seleccionada no incluye recolección en sede. Vuelve a cotizar el envío para ver las transportadoras disponibles.",
    );
  }
}

/**
 * Server-side tamper-proof checkout verification (NIST PR.DS-02 / OWASP A04).
 * Ensures the quotation belongs to the authenticated buyer, has not expired,
 * was not already consumed, is not a custom parcel, matches destination postal
 * code and cart fingerprint/subtotal, and resolves the server-computed COP cost.
 */
export async function executeValidateCheckoutRate(
  deps: Pick<LogisticsDeps, "quotationModel"> &
    Partial<Pick<LogisticsDeps, "skydropxConfig">>,
  userId: string,
  quotationId: string,
  rateId: string,
  destinationPostalCode?: string | null,
  checkoutContext?: CheckoutRateValidationContext,
): Promise<VerifiedCheckoutRate> {
  const cleanQuoteId = quotationId.trim();
  const cleanRateId = rateId.trim();
  const quote = await deps.quotationModel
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
  if (quote.isCustomParcel) {
    throw new BadRequestException(
      "Esta cotización corresponde a un paquete personalizado y no puede usarse en el checkout de tienda.",
    );
  }
  if (quote.consumedOrderNumber) {
    throw new BadRequestException(
      "Esta cotización de envío ya fue utilizada en otro pedido. Cotiza nuevamente.",
    );
  }

  assertQuotePostalCodeMatch(
    quote.destinationPostalCode,
    destinationPostalCode,
    checkoutContext?.requirePostalMatch,
  );
  assertQuoteCartIntegrity(quote, checkoutContext);

  const rate = quote.rates.find(
    (r) => r.rateId === cleanRateId && r.purchasable,
  );
  if (!rate) {
    throw new BadRequestException(
      "La tarifa de transportadora seleccionada no es válida o ya no está disponible.",
    );
  }

  await assertRateMatchesPickupPolicy(deps, rate);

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
    cartFingerprint: quote.cartFingerprint ?? null,
    itemsSubtotal: quote.itemsSubtotal ?? null,
  };
}

export async function executeClaimOrVerifyCheckoutShipping(
  deps: Pick<LogisticsDeps, "quotationModel" | "skydropxConfig" | "httpClient">,
  input: ClaimOrVerifyCheckoutShippingInput,
): Promise<void> {
  if (input.verifiedRate) {
    const expectedFp = computeCartQuoteFingerprint(
      input.items,
      input.itemsSubtotal,
    );
    const subtotalMismatch =
      typeof input.verifiedRate.itemsSubtotal === "number" &&
      input.verifiedRate.itemsSubtotal !== Math.round(input.itemsSubtotal);
    if (
      !input.verifiedRate.cartFingerprint ||
      input.verifiedRate.cartFingerprint !== expectedFp ||
      subtotalMismatch
    ) {
      throw new BadRequestException(
        "El contenido o subtotal del carrito cambió respecto a la cotización de envío. Vuelve a cotizar antes de confirmar el pedido.",
      );
    }

    const claimed = await deps.quotationModel.findOneAndUpdate(
      {
        skydropxQuotationId: input.verifiedRate.quotationId.trim(),
        userId: input.userId,
        consumedOrderNumber: null,
        expiresAt: { $gt: new Date() },
      },
      { $set: { consumedOrderNumber: input.orderNumber } },
      { returnDocument: "after" },
    );
    if (!claimed) {
      throw new ConflictException(
        "La cotización de envío ya fue utilizada o expiró. Cotiza nuevamente antes de confirmar el pedido.",
      );
    }
    return;
  }

  if (!input.requiresShipping || !deps.httpClient.isConfigured()) {
    return;
  }

  const config = await deps.skydropxConfig.getOrCreateConfig();
  if (!config.enabled || !config.autoQuoteAtCheckout) {
    return;
  }

  const lvl = (input.membershipLevel || "").trim().toLowerCase();
  const isLegend = lvl === "legend";
  const threshold = config.freeShippingThresholdCop;
  const qualifiesForFreeShipping =
    input.allFreeShipping ||
    (Boolean(config.legendFreeShipping) && isLegend) ||
    (typeof threshold === "number" &&
      threshold > 0 &&
      input.itemsSubtotal >= threshold);

  if (!qualifiesForFreeShipping) {
    throw new BadRequestException(
      "Debes cotizar y seleccionar una tarifa de envío antes de confirmar tu pedido.",
    );
  }
}

export async function executeReleaseCheckoutQuotation(
  deps: Pick<LogisticsDeps, "quotationModel">,
  quotationId: string,
  orderNumber: string,
): Promise<void> {
  await deps.quotationModel
    .updateOne(
      {
        skydropxQuotationId: quotationId.trim(),
        consumedOrderNumber: orderNumber,
      },
      { $set: { consumedOrderNumber: null } },
    )
    .catch(() => {});
}
