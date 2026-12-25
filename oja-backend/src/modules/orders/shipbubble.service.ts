import { Prisma } from "../../../generated/prisma/client.js";
import { AppError } from "../../lib/AppError.js";
import { ShipbubbleApiError, shipbubbleClient } from "../../lib/providers/shipbubble.js";
import { getPrismaClient } from "../../lib/prisma.js";
import { assertCartAvailable, aggregateCartItems, effectiveUnitPrice, loadCartContext } from "./service.js";
import { destinationFingerprint, cartFingerprint, addressFingerprint } from "./shipbubble-fingerprint.js";
import { shipbubbleRatesSchema, type ShipbubbleRatesInput } from "./schemas.js";
import { validateOrThrow } from "../../lib/validate.js";
import type { CartContext, CartEntry } from "./service.js";

const QUOTE_TTL_MS = 15 * 60_000;

function redactAddressValidationDetail(value: string | undefined, contact: {
  name: string;
  email: string;
  phone: string;
  address: string;
}): string | undefined {
  if (value === undefined) return undefined;
  let safe = value.slice(0, 500);
  for (const sensitive of [contact.name, contact.email, contact.phone, contact.address]) {
    if (sensitive.trim() !== "") safe = safe.split(sensitive).join("[redacted]");
  }
  return safe
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[redacted email]")
    .replace(/\+?\d[\d\s().-]{6,}\d/g, "[redacted phone]");
}

function localPickupDate(): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Africa/Lagos",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

function toFiniteNumber(value: unknown): number | null {
  const number = typeof value === "number" ? value : Number(value);
  return Number.isFinite(number) ? number : null;
}

/** Shipbubble expects Nigerian sender phones in compact international format. */
function toNigeriaE164(phone: string): string | null {
  const digits = phone.replace(/\D/g, "");
  let e164: string;
  if (digits.startsWith("234") && digits.length === 13) {
    e164 = `+${digits}`;
  } else if (digits.startsWith("0") && digits.length === 11) {
    e164 = `+234${digits.slice(1)}`;
  } else if (digits.length === 10) {
    e164 = `+234${digits}`;
  } else {
    return null;
  }
  return /^\+234\d{10}$/.test(e164) ? e164 : null;
}

function buildPickupAddress(branchAddress: string, storeLocation: string): string {
  const cleanAddress = branchAddress.trim().replace(/[\s,;]+$/, "");
  const cleanLocation = storeLocation.trim().replace(/^[,;\s]+|[,;\s]+$/g, "");
  const parts = [cleanAddress];
  if (cleanLocation !== "" && !cleanAddress.toLowerCase().includes(cleanLocation.toLowerCase())) {
    parts.push(cleanLocation);
  }
  if (!parts.join(", ").toLowerCase().match(/\bnigeria\b/)) {
    parts.push("Nigeria");
  }
  return parts.join(", ");
}

async function validatedAddressCode(
  storeId: string,
  addressRole: "merchant_pickup" | "customer_delivery",
  contact: { name: string; email: string; phone: string; address: string },
): Promise<number> {
  const fingerprint = addressFingerprint(contact);
  const prisma = getPrismaClient();
  const cached = await prisma.shipbubbleAddressCache.findUnique({
    where: { storeId_fingerprint: { storeId, fingerprint } },
    select: { addressCode: true },
  });
  if (cached !== null) return cached.addressCode;

  let validated: { address_code: number; formatted_address?: string };
  try {
    validated = await shipbubbleClient.validateAddress(contact);
  } catch (error) {
    if (error instanceof ShipbubbleApiError) {
      console.error("[shipping] Shipbubble address validation failed", {
        addressRole,
        httpStatus: error.statusCode,
        providerMessage: redactAddressValidationDetail(error.providerMessage, contact),
        providerErrors: error.providerErrors
          .map((detail) => redactAddressValidationDetail(detail, contact))
          .filter((detail): detail is string => detail !== undefined),
      });
      // These responses indicate provider access, endpoint, throttling, or
      // availability trouble, not necessarily a bad street address.
      if ([401, 403, 404, 429].includes(error.statusCode) || error.statusCode >= 500) {
        throw new AppError(502, "SHIPBUBBLE_ADDRESS_VALIDATION_UNAVAILABLE", "Shipbubble address validation is temporarily unavailable; try again later");
      }
      if (addressRole === "merchant_pickup") {
        throw new AppError(422, "SHIPBUBBLE_PICKUP_ADDRESS_INVALID", "Shipbubble rejected the merchant's pickup details. Check the default branch address and the store contact name, email and phone.");
      }
      throw new AppError(422, "SHIPBUBBLE_CUSTOMER_ADDRESS_INVALID", "Shipbubble could not validate the customer's delivery address. Check the street address, city, state and phone number, or choose manual delivery or pickup.");
    }
    throw error;
  }
  if (!Number.isSafeInteger(validated.address_code) || validated.address_code <= 0) {
    throw new AppError(502, "SHIPBUBBLE_INVALID_RESPONSE", "Shipbubble returned an invalid address code");
  }
  const saved = await prisma.shipbubbleAddressCache.upsert({
    where: { storeId_fingerprint: { storeId, fingerprint } },
    create: {
      storeId,
      fingerprint,
      addressCode: validated.address_code,
      formattedAddress: validated.formatted_address ?? null,
    },
    update: {},
    select: { addressCode: true },
  });
  return saved.addressCode;
}

export async function createShipbubbleRates(storeId: string, rawInput: unknown) {
  const input = validateOrThrow(shipbubbleRatesSchema, rawInput) as ShipbubbleRatesInput;
  if (input.deliveryOptionId !== "shipbubble") {
    throw new AppError(404, "DELIVERY_OPTION_NOT_FOUND", "Shipbubble is offered automatically; select its storefront option");
  }
  const prisma = getPrismaClient();
  const store = await prisma.store.findUnique({
    where: { id: storeId },
    select: {
      name: true,
      location: true,
      businessPhone: true,
      defaultBranchId: true,
      defaultBranch: { select: { name: true, address: true } },
      owner: { select: { account: { select: { email: true, firstName: true, lastName: true } } } },
    },
  });
  if (store === null || store.defaultBranchId === null || store.defaultBranch === null) {
    throw new AppError(409, "STORE_NOT_CONFIGURED", "This store has no default branch");
  }
  if (store.defaultBranch.address === null || store.defaultBranch.address.trim().length === 0) {
    throw new AppError(409, "STORE_SHIPPING_ADDRESS_REQUIRED", "Add the store's pickup address to its main branch to show live courier prices");
  }
  const account = store.owner?.account;
  const senderName = [account?.firstName, account?.lastName].filter(Boolean).join(" ") || store.name;
  if (!account?.email) throw new AppError(409, "STORE_CONTACT_REQUIRED", "The store owner needs a verified email address for delivery bookings");
  const senderPhone = toNigeriaE164(store.businessPhone);
  if (senderPhone === null) {
    throw new AppError(409, "STORE_CONTACT_REQUIRED", "Update the store business phone to a valid Nigerian number before requesting Shipbubble rates");
  }
  const branchAddress = store.defaultBranch.address.trim();
  const senderCode = await validatedAddressCode(storeId, "merchant_pickup", {
    name: senderName,
    email: account.email,
    phone: senderPhone,
    address: buildPickupAddress(branchAddress, store.location),
  });

  const quantities = aggregateCartItems(input.items);
  const context = await loadCartContext(storeId, store.defaultBranchId, quantities);
  assertCartAvailable(quantities, context);
  const missingWeights = [...quantities.values()].filter((line) => context.byId.get(line.productId)?.shippingWeightKg == null);
  if (missingWeights.length > 0) {
    throw new AppError(409, "SHIPPING_WEIGHT_REQUIRED", "Live courier prices are unavailable because a cart product is missing its shipping weight; choose manual delivery or pickup");
  }

  const missingShippingDetails = [...quantities.values()].filter((line) => {
    const product = context.byId.get(line.productId)!;
    return product.shipbubbleCategoryId === null || product.shipbubbleBoxSizeId === null;
  });
  if (missingShippingDetails.length > 0) {
    throw new AppError(409, "SHIPBUBBLE_PRODUCT_DETAILS_REQUIRED", "Live courier prices are unavailable because a product is missing its Shipbubble category or package size; choose manual delivery or pickup");
  }

  const totalWeightKg = [...quantities.values()].reduce((sum, line) => {
    const weight = Number(context.byId.get(line.productId)!.shippingWeightKg!.toString());
    return sum + weight * line.quantity;
  }, 0);
  const providerBoxes = await shipbubbleClient.fetchBoxes();
  const cartLines = [...quantities.values()];
  const categoryIds = new Set(cartLines.map((line) => context.byId.get(line.productId)!.shipbubbleCategoryId!));
  if (categoryIds.size !== 1) {
    throw new AppError(409, "SHIPBUBBLE_MIXED_CATEGORIES", "Shipbubble can quote one package category per order; split this cart or choose manual delivery or pickup");
  }
  const boxDetails = cartLines.map((line) => {
    const product = context.byId.get(line.productId)!;
    const box = providerBoxes.find((item) => item.box_size_id === product.shipbubbleBoxSizeId);
    if (box === undefined) throw new AppError(409, "SHIPBUBBLE_PACKAGE_SIZE_UNAVAILABLE", `The package size saved for ${product.name} is no longer available; update the product shipping details`);
    return { line, product, box };
  });
  const packageDimension = {
    length: Math.max(...boxDetails.map(({ box }) => box.length)),
    width: Math.max(...boxDetails.map(({ box }) => box.width)),
    height: boxDetails.reduce((total, { line, box }) => total + box.height * line.quantity, 0),
  };
  const packageSizeNames = [...new Set(boxDetails.map(({ box }) => box.name))];
  const packageSize = packageSizeNames.length === 1 ? packageSizeNames[0]! : "Combined parcel";
  const packageMaxWeightKg = Math.max(...boxDetails.map(({ box }) => box.max_weight));
  if (totalWeightKg > packageMaxWeightKg) {
    throw new AppError(409, "SHIPBUBBLE_PACKAGE_WEIGHT_EXCEEDED", "This cart is heavier than the selected product package allows; update product package sizes or choose manual delivery or pickup");
  }
  const categoryId = categoryIds.values().next().value as number;

  const receiverCode = await validatedAddressCode(storeId, "customer_delivery", {
    name: input.customer.name,
    email: input.customer.email,
    phone: input.deliveryPhone,
    address: `${input.deliveryAddress}, ${input.deliveryCity}, ${input.deliveryState}, Nigeria`,
  });
  const packageItems = [...quantities.values()].map((line) => {
    const product = context.byId.get(line.productId)!;
    return {
      name: product.name,
      description: (product.description ?? product.name).slice(0, 500),
      unit_weight: product.shippingWeightKg!.toFixed(3),
      unit_amount: effectiveUnitPrice(line, context).toFixed(2),
      quantity: String(line.quantity),
    };
  });
  let rateData: Record<string, unknown>;
  try {
    rateData = await shipbubbleClient.fetchRates({
      sender_address_code: senderCode,
      reciever_address_code: receiverCode,
      pickup_date: localPickupDate(),
      category_id: categoryId,
      package_items: packageItems,
      package_dimension: packageDimension,
      ...(input.deliveryInstructions ? { delivery_instructions: input.deliveryInstructions } : {}),
    });
  } catch (error) {
    if (error instanceof ShipbubbleApiError) {
      throw new AppError(502, "SHIPBUBBLE_RATES_FAILED", "Shipbubble could not return delivery options for this route");
    }
    throw error;
  }

  const requestToken = rateData.request_token;
  const rawCouriers = rateData.couriers;
  if (typeof requestToken !== "string" || !Array.isArray(rawCouriers)) {
    throw new AppError(502, "SHIPBUBBLE_INVALID_RESPONSE", "Shipbubble returned an incomplete rates response");
  }
  const courierOptions = rawCouriers.flatMap((raw) => {
    if (raw === null || typeof raw !== "object") return [];
    const courier = raw as Record<string, unknown>;
    const fee = toFiniteNumber(courier.rate_card_amount ?? courier.total);
    const courierId = courier.courier_id;
    if (fee === null || fee < 0 || courierId === undefined || courier.service_code === undefined) return [];
    return [{
      courierId: String(courierId),
      serviceCode: String(courier.service_code),
      name: String(courier.courier_name ?? courier.service_code),
      fee: fee.toFixed(2),
      providerFee: (toFiniteNumber(courier.total) ?? fee).toFixed(2),
      currency: String(courier.rate_card_currency ?? courier.currency ?? "NGN"),
      serviceType: typeof courier.service_type === "string" ? courier.service_type : null,
      deliveryEta: typeof courier.delivery_eta === "string" ? courier.delivery_eta : null,
      deliveryEtaTime: typeof courier.delivery_eta_time === "string" ? courier.delivery_eta_time : null,
      trackingLevel: toFiniteNumber(courier.tracking_level),
      imageUrl: typeof courier.courier_image === "string" ? courier.courier_image : null,
    }];
  });
  if (courierOptions.length === 0) {
    throw new AppError(422, "SHIPBUBBLE_NO_RATES", "Shipbubble has no available courier for this route; choose manual delivery or pickup");
  }

  const [cartHash, destinationHash] = [
    cartFingerprint(quantities, context, { categoryId, ...packageDimension, packageSize }, (line, ctx) => effectiveUnitPrice(line, ctx).toFixed(2)),
    destinationFingerprint({
      name: input.customer.name,
      email: input.customer.email,
      phone: input.deliveryPhone,
      address: input.deliveryAddress,
      city: input.deliveryCity,
      state: input.deliveryState,
      instructions: input.deliveryInstructions,
    }),
  ];
  const quote = await prisma.shipbubbleRateQuote.create({
    data: {
      storeId,
      deliveryOptionId: null,
      requestToken,
      packageSize,
      cartFingerprint: cartHash,
      destinationFingerprint: destinationHash,
      courierRates: rawCouriers as Prisma.InputJsonValue,
      expiresAt: new Date(Date.now() + QUOTE_TTL_MS),
    },
    select: { id: true, expiresAt: true },
  });
  return { quoteId: quote.id, expiresAt: quote.expiresAt, packageSize, estimatedWeightKg: Number(totalWeightKg.toFixed(3)), options: courierOptions };
}

export interface SelectedShipbubbleRate {
  quoteId: string;
  requestToken: string;
  courierId: string;
  serviceCode: string;
  courierName: string;
  customerFee: string;
  providerFee: string;
  currency: string;
  packageSize: string;
}

export async function verifyShipbubbleCheckoutQuote(input: {
  storeId: string;
  optionId: string | null;
  quoteId: string;
  courierId: string;
  serviceCode: string;
  quantities: Map<string, CartEntry>;
  context: CartContext;
  destination: { name: string; email: string; phone: string; address: string; city: string; state: string; instructions?: string };
}): Promise<SelectedShipbubbleRate> {
  const { storeId, optionId, quoteId, courierId, serviceCode, quantities, context, destination } = input;
  const quote = await getPrismaClient().shipbubbleRateQuote.findFirst({
    where: {
      id: quoteId,
      storeId,
      deliveryOptionId: optionId,
      consumedAt: null,
      expiresAt: { gt: new Date() },
    },
    select: { id: true, requestToken: true, packageSize: true, cartFingerprint: true, destinationFingerprint: true, courierRates: true },
  });
  if (quote === null) throw new AppError(409, "SHIPBUBBLE_QUOTE_EXPIRED", "Delivery rates expired; request updated rates");
  const providerBoxes = await shipbubbleClient.fetchBoxes();
  const cartLines = [...quantities.values()];
  const categoryIds = new Set(cartLines.map((line) => context.byId.get(line.productId)!.shipbubbleCategoryId!));
  if (categoryIds.size !== 1) throw new AppError(409, "SHIPBUBBLE_MIXED_CATEGORIES", "Shipbubble can quote one package category per order");
  const boxDetails = cartLines.map((line) => {
    const product = context.byId.get(line.productId)!;
    const box = providerBoxes.find((item) => item.box_size_id === product.shipbubbleBoxSizeId);
    if (box === undefined) throw new AppError(409, "SHIPBUBBLE_PACKAGE_SIZE_UNAVAILABLE", "A product package size is no longer available; request updated rates");
    return { line, box };
  });
  const packageDimension = {
    length: Math.max(...boxDetails.map(({ box }) => box.length)),
    width: Math.max(...boxDetails.map(({ box }) => box.width)),
    height: boxDetails.reduce((total, { line, box }) => total + box.height * line.quantity, 0),
  };
  const packageSizeNames = [...new Set(boxDetails.map(({ box }) => box.name))];
  const packageSize = packageSizeNames.length === 1 ? packageSizeNames[0]! : "Combined parcel";
  const categoryId = categoryIds.values().next().value as number;
  const currentCartHash = cartFingerprint(quantities, context, { categoryId, ...packageDimension, packageSize }, (line, ctx) => effectiveUnitPrice(line, ctx).toFixed(2));
  const currentDestinationHash = destinationFingerprint(destination);
  if (quote.cartFingerprint !== currentCartHash || quote.destinationFingerprint !== currentDestinationHash) {
    throw new AppError(409, "SHIPBUBBLE_QUOTE_MISMATCH", "Cart or delivery details changed; request updated rates");
  }
  if (!Array.isArray(quote.courierRates)) throw new AppError(502, "SHIPBUBBLE_INVALID_RESPONSE", "Stored delivery quote is invalid");
  const selected = quote.courierRates.find((item) => {
    if (item === null || typeof item !== "object" || Array.isArray(item)) return false;
    const rate = item as Record<string, unknown>;
    return String(rate.courier_id) === courierId && String(rate.service_code) === serviceCode;
  });
  if (selected === undefined || selected === null || typeof selected !== "object" || Array.isArray(selected)) {
    throw new AppError(409, "SHIPBUBBLE_RATE_NOT_FOUND", "Selected courier is not in the current quote");
  }
  const rate = selected as Record<string, unknown>;
  const fee = toFiniteNumber(rate.rate_card_amount ?? rate.total);
  const providerFee = toFiniteNumber(rate.total);
  if (fee === null || fee < 0) throw new AppError(502, "SHIPBUBBLE_INVALID_RESPONSE", "Selected courier rate has no valid fee");
  return {
    quoteId: quote.id,
    requestToken: quote.requestToken,
    courierId,
    serviceCode,
    courierName: String(rate.courier_name ?? rate.service_code),
    customerFee: fee.toFixed(2),
    providerFee: (providerFee ?? fee).toFixed(2),
    currency: String(rate.rate_card_currency ?? rate.currency ?? "NGN"),
    packageSize,
  };
}

function providerDataNumber(value: unknown): number | null {
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

export async function bookShipbubbleShipment(storeId: string, orderId: string) {
  shipbubbleClient.assertConfigured();
  const prisma = getPrismaClient();
  const order = await prisma.order.findFirst({
    where: { id: orderId, storeId },
    select: {
      id: true,
      status: true,
      deliveryKind: true,
      deliveryProvider: true,
      fulfillmentStatus: true,
      deliveryFee: true,
      courierName: true,
      shipbubbleCourierId: true,
      shipbubbleServiceCode: true,
      shipbubbleRateQuote: { select: { requestToken: true } },
      shipbubbleShipment: true,
    },
  });
  if (order === null) throw new AppError(404, "ORDER_NOT_FOUND", "Order not found");
  if (order.shipbubbleShipment?.bookingState === "BOOKED") {
    return {
      providerOrderId: order.shipbubbleShipment.providerOrderId,
      courierName: order.shipbubbleShipment.courierName,
      trackingUrl: order.shipbubbleShipment.trackingUrl,
      bookingState: order.shipbubbleShipment.bookingState,
    };
  }
  if (order.status !== "PAID") throw new AppError(409, "ORDER_NOT_PAID", "Confirm payment before booking delivery");
  if (order.deliveryProvider !== "shipbubble" || order.deliveryKind !== "DELIVERY") {
    throw new AppError(409, "SHIPBUBBLE_NOT_SELECTED", "This order does not use Shipbubble delivery");
  }
  if (order.fulfillmentStatus !== "PREPARING") {
    throw new AppError(409, "ORDER_NOT_READY_FOR_BOOKING", "Confirm and prepare the order before booking delivery");
  }
  if (
    order.shipbubbleRateQuote === null ||
    order.shipbubbleCourierId === null ||
    order.shipbubbleServiceCode === null ||
    order.courierName === null
  ) {
    throw new AppError(409, "SHIPBUBBLE_QUOTE_MISSING", "The order has no selected Shipbubble quote");
  }

  let booking = order.shipbubbleShipment;
  if (booking?.bookingState === "BOOKED") return booking;
  if (booking?.bookingState === "CREATING" || booking?.bookingState === "UNKNOWN") {
    throw new AppError(409, "SHIPBUBBLE_BOOKING_PENDING", "A booking attempt is already in progress or needs reconciliation");
  }
  if (booking === null) {
    try {
      booking = await prisma.shipbubbleShipment.create({
        data: {
          storeId,
          orderId,
          requestToken: order.shipbubbleRateQuote.requestToken,
          courierId: order.shipbubbleCourierId,
          serviceCode: order.shipbubbleServiceCode,
          courierName: order.courierName,
          customerFee: order.deliveryFee,
          bookingState: "CREATING",
        },
      });
    } catch (error) {
      const existing = await prisma.shipbubbleShipment.findUnique({ where: { orderId } });
      if (existing !== null) throw new AppError(409, "SHIPBUBBLE_BOOKING_PENDING", "A booking attempt is already in progress");
      throw error;
    }
  } else {
    booking = await prisma.shipbubbleShipment.update({
      where: { id: booking.id },
      data: { bookingState: "CREATING", providerResponse: Prisma.JsonNull },
    });
  }

  let providerResponse: Record<string, unknown>;
  try {
    providerResponse = await shipbubbleClient.createLabel({
      request_token: booking.requestToken,
      service_code: booking.serviceCode,
      courier_id: booking.courierId,
    });
  } catch (error) {
    if (error instanceof ShipbubbleApiError) {
      await prisma.shipbubbleShipment.update({
        where: { id: booking.id },
        data: { bookingState: "FAILED" },
      });
      throw new AppError(502, "SHIPBUBBLE_BOOKING_FAILED", "Shipbubble could not book this shipment; no shipment was created");
    }
    await prisma.shipbubbleShipment.update({
      where: { id: booking.id },
      data: { bookingState: "UNKNOWN" },
    });
    throw error;
  }

  const providerOrderId = providerResponse.order_id;
  if (typeof providerOrderId !== "string" || providerOrderId.length === 0) {
    await prisma.shipbubbleShipment.update({
      where: { id: booking.id },
      data: { bookingState: "UNKNOWN", providerResponse: providerResponse as Prisma.InputJsonValue },
    });
    throw new AppError(502, "SHIPBUBBLE_INVALID_RESPONSE", "Shipment response did not include a provider reference");
  }
  const courier = providerResponse.courier !== null && typeof providerResponse.courier === "object"
    ? providerResponse.courier as Record<string, unknown>
    : {};
  const payment = providerResponse.payment !== null && typeof providerResponse.payment === "object"
    ? providerResponse.payment as Record<string, unknown>
    : {};
  const trackingUrl = safeShipbubbleUrl(providerResponse.tracking_url);
  const providerFee = providerDataNumber(payment.shipping_fee);
  const trackingCode = typeof courier.tracking_code === "string" ? courier.tracking_code : null;
  const courierName = typeof courier.name === "string" ? courier.name : order.courierName;

  const saved = await prisma.$transaction(async (tx) => {
    const changed = await tx.order.updateMany({
      where: { id: order.id, storeId, status: "PAID", fulfillmentStatus: "PREPARING", deliveryProvider: "shipbubble" },
      data: {
        fulfillmentStatus: "READY_FOR_DISPATCH",
        courierName: courierName.slice(0, 200),
        ...(typeof courier.phone === "string" ? { courierPhone: courier.phone.slice(0, 30) } : {}),
        shipmentReference: (trackingCode ?? providerOrderId).slice(0, 200),
        ...(trackingUrl !== null ? { trackingUrl } : {}),
      },
    });
    if (changed.count !== 1) throw new AppError(409, "ORDER_CHANGED", "Order changed during shipment booking; reconcile the provider shipment");
    await tx.orderFulfillmentEvent.create({
      data: {
        orderId,
        status: "READY_FOR_DISPATCH",
        source: "SHIPBUBBLE",
        courierName: courierName.slice(0, 200),
        shipmentReference: (trackingCode ?? providerOrderId).slice(0, 200),
        idempotencyKey: `shipbubble:booked:${providerOrderId}`,
      },
    });
    return tx.shipbubbleShipment.update({
      where: { id: booking!.id },
      data: {
        bookingState: "BOOKED",
        providerOrderId,
        providerStatus: typeof providerResponse.status === "string" ? providerResponse.status : "pending",
        courierName: courierName.slice(0, 200),
        ...(providerFee === null ? {} : { providerFee }),
        ...(typeof payment.currency === "string" ? { currency: payment.currency.slice(0, 8) } : {}),
        ...(trackingUrl !== null ? { trackingUrl } : {}),
        providerResponse: providerResponse as Prisma.InputJsonValue,
      },
    });
  });
  return saved;
}

function safeShipbubbleUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? url.toString() : null;
  } catch {
    return null;
  }
}

export async function cancelShipbubbleShipment(storeId: string, orderId: string) {
  shipbubbleClient.assertConfigured();
  const prisma = getPrismaClient();
  const shipment = await prisma.shipbubbleShipment.findFirst({
    where: { orderId, storeId },
    select: { id: true, providerOrderId: true, bookingState: true },
  });
  if (shipment === null || shipment.providerOrderId === null || shipment.bookingState !== "BOOKED") {
    throw new AppError(404, "SHIPBUBBLE_SHIPMENT_NOT_FOUND", "No active Shipbubble shipment exists for this order");
  }
  const orderState = await prisma.order.findFirst({
    where: { id: orderId, storeId },
    select: { status: true, fulfillmentStatus: true },
  });
  if (orderState?.status !== "PAID" || orderState.fulfillmentStatus !== "READY_FOR_DISPATCH") {
    throw new AppError(409, "SHIPBUBBLE_CANCELLATION_UNAVAILABLE", "Only a paid shipment that has not yet been dispatched can be cancelled");
  }
  let response: Record<string, unknown>;
  try {
    response = await shipbubbleClient.cancelLabel(shipment.providerOrderId);
  } catch (error) {
    if (error instanceof ShipbubbleApiError) {
      throw new AppError(409, "SHIPBUBBLE_CANCELLATION_FAILED", "Shipbubble could not cancel this shipment; it may already be in transit");
    }
    throw error;
  }
  const fingerprint = `shipbubble:cancel:${shipment.providerOrderId}`;
  await prisma.$transaction(async (tx) => {
    const changed = await tx.order.updateMany({
      where: { id: orderId, storeId, status: "PAID", fulfillmentStatus: "READY_FOR_DISPATCH" },
      data: { fulfillmentStatus: "CANCELLED" },
    });
    if (changed.count !== 1) throw new AppError(409, "SHIPBUBBLE_CANCELLATION_UNAVAILABLE", "Order changed while cancelling shipment");
    {
      await tx.orderFulfillmentEvent.create({
        data: {
          orderId,
          status: "CANCELLED",
          source: "SHIPBUBBLE",
          note: "Shipbubble shipment cancelled",
          idempotencyKey: fingerprint,
        },
      });
    }
    await tx.shipbubbleShipment.update({
      where: { id: shipment.id },
      data: { bookingState: "CANCELLED", providerStatus: "cancelled", providerResponse: response as Prisma.InputJsonValue },
    });
  });
  return { cancelled: true, refundIssued: false };
}
