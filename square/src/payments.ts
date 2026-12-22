// Square as an online `PaymentProvider`.
//
// Square has no equivalent of a checkout session that a host's own page can
// drive: there is a card form in the browser (Web Payments SDK) that yields a
// one-time token, an Orders API that adds an order up, and a Payments API that
// charges it. So the session lives with the host, in a `SquareCheckoutStore`:
//
//   createCheckout    saves what is being bought and returns its id
//   priceCheckout     adds it up for an address (Square does the arithmetic)
//   payCheckout       makes the order and charges the card, once
//   retrieveCheckout  what happened, asking Square when we are not sure
//
// Metadata stays in the store. Square keeps ten short entries per order, far
// less than a shop hangs off a sale; only the session id travels there.
//
// Square does not work out sales tax for API orders. `taxRule` is the host's
// own answer to "what is this taxed at, delivered there".

import type {
  Address,
  CheckoutLineItem,
  CheckoutSession,
  CheckoutTotals,
  CreateCheckoutInput,
  PaymentProvider,
  PaymentRefund,
  WebhookEvent,
} from "@absolutejs/commerce";
import type { SquareConfig } from "./index";
import {
  assertSquareSignature,
  createSquareRequest,
  DEFAULT_CURRENCY,
  SquareRequestError,
} from "./request";

/** Where a sale lands, for the tax rule. */
type Place = { country: string; postalCode?: string; state?: string };

/** The rate for one line at one place, or null when it is not taxed. */
export type SquareTaxRule = (
  line: Pick<CheckoutLineItem, "name" | "taxCode">,
  place: Place,
) => { name: string; percent: number } | null;

export type SquareCheckoutStatus = "open" | "paying" | "complete";

export type SquareCheckoutRecord = {
  buyer: SquareBuyer | null;
  id: string;
  input: CreateCheckoutInput;
  /** Set as soon as a Square order exists, before any money moves. */
  orderId: string | null;
  paymentId: string | null;
  status: SquareCheckoutStatus;
  totals: CheckoutTotals | null;
  updatedAt: Date;
};

export type SquareCheckoutStore = {
  create: (record: SquareCheckoutRecord) => Promise<void>;
  read: (id: string) => Promise<SquareCheckoutRecord | null>;
  readByOrder: (orderId: string) => Promise<SquareCheckoutRecord | null>;
  /** Apply the change, but only while the record is still in `from` (when
   *  given), in one step. False means someone else got there first: this is
   *  what stops two clicks charging twice. */
  update: (
    id: string,
    change: Partial<Omit<SquareCheckoutRecord, "id" | "input">>,
    from?: SquareCheckoutStatus,
  ) => Promise<boolean>;
};

export type SquareBuyer = {
  address: Address | null;
  email: string;
  phone?: string | null;
};
export type SquarePayInput = SquareBuyer & {
  /** The one-time token from Square's card form or a wallet button. */
  sourceId: string;
};

export type SquarePaymentsConfig = SquareConfig & {
  /** The seller's location the sale belongs to. */
  locationId: string;
  store: SquareCheckoutStore;
  taxRule?: SquareTaxRule;
};

/** A refusal the buyer can do something about, in words meant for them. */
export class SquarePaymentError extends Error {
  readonly code: string;
  /** For `@absolutejs/commerce/health`: Square working, the card refused. */
  readonly commerceFailure = "declined" as const;
  constructor(code: string, message: string, options?: ErrorOptions) {
    super(message, options);
    this.code = code;
    this.name = "SquarePaymentError";
  }
}

type Money = { amount?: number; currency?: string };
type SquareRecipient = {
  address?: {
    address_line_1?: string;
    address_line_2?: string;
    administrative_district_level_1?: string;
    country?: string;
    locality?: string;
    postal_code?: string;
  };
  display_name?: string;
  phone_number?: string;
};
type SquareOrder = {
  fulfillments?: Array<{ shipment_details?: { recipient?: SquareRecipient } }>;
  id?: string;
  state?: string;
  net_amount_due_money?: Money;
  tenders?: Array<{ payment_id?: string }>;
  total_discount_money?: Money;
  total_money?: Money;
  total_service_charge_money?: Money;
  total_tax_money?: Money;
};
type SquarePaymentBody = {
  buyer_email_address?: string;
  id?: string;
  order_id?: string;
  processing_fee?: Array<{ amount_money?: Money }>;
  status?: string;
  updated_at?: string;
};
type SquareRefundBody = { id?: string; status?: string };

const PERCENT = 100;
const NAME_LIMIT = 500;
const REFERENCE_LIMIT = 40;
// Only a 4xx is Square saying no; no answer (0), an unreadable 2xx or a 5xx
// may have charged the card.
const CLIENT_ERROR_STATUS = 400;
const SERVER_ERROR_STATUS = 500;
const STALE_PAYING_MS = 2 * 60 * 1000;
const PERCENT_COUPON = "square-percent:";
const AMOUNT_COUPON = "square-amount:";
const SESSION_PLACEHOLDER = "{CHECKOUT_SESSION_ID}";

/** What to tell someone whose card was refused. Anything not listed is a
 *  fault on our side of the counter, not theirs. */
const DECLINES: Record<string, string> = {
  ADDRESS_VERIFICATION_FAILURE:
    "The billing ZIP code doesn’t match this card. Check it and try again.",
  CARD_DECLINED_CALL_ISSUER:
    "Your bank wants to hear from you first. Call the number on the card, or use another card.",
  CARD_DECLINED_VERIFICATION_REQUIRED:
    "Your bank needs to confirm it’s you. Try again, or use another card.",
  CARD_EXPIRED: "That card has expired. Use another card.",
  CARD_NOT_SUPPORTED: "We can’t take that kind of card. Use another one.",
  CVV_FAILURE:
    "The security code doesn’t match this card. Check it and try again.",
  EXPIRATION_FAILURE: "Check the card’s expiry date and try again.",
  GENERIC_DECLINE: "Your bank turned that card down. Use another card.",
  INSUFFICIENT_FUNDS: "That card doesn’t have enough on it. Use another card.",
  INVALID_CARD: "That card number isn’t right. Check it and try again.",
  INVALID_EXPIRATION: "Check the card’s expiry date and try again.",
  INVALID_POSTAL_CODE:
    "The billing ZIP code doesn’t match this card. Check it and try again.",
  TRANSACTION_LIMIT:
    "That’s more than this card allows at once. Use another card, or call your bank.",
};
const PAN_CODES = new Set([
  "PAN_FAILURE",
  "CARD_TOKEN_EXPIRED",
  "CARD_TOKEN_USED",
]);

const declineFor = (error: unknown) => {
  if (!(error instanceof SquareRequestError)) return null;
  const code = error.code ?? "";
  if (DECLINES[code])
    return new SquarePaymentError(code, DECLINES[code], { cause: error });
  if (PAN_CODES.has(code))
    return new SquarePaymentError(
      code,
      "That card didn’t go through. Enter it again.",
      { cause: error },
    );

  return error.category === "PAYMENT_METHOD_ERROR"
    ? new SquarePaymentError(code, DECLINES.GENERIC_DECLINE as string, {
        cause: error,
      })
    : null;
};

const digest = async (text: string) => {
  const bytes = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );

  return Array.from(new Uint8Array(bytes), (byte) =>
    byte.toString(16).padStart(2, "0"),
  )
    .join("")
    .slice(0, REFERENCE_LIMIT);
};

const couponDiscount = (couponId: string | undefined, currency: string) => {
  if (!couponId) return null;
  if (couponId.startsWith(PERCENT_COUPON))
    return {
      name: "Discount",
      percentage: couponId.slice(PERCENT_COUPON.length),
      scope: "ORDER",
      uid: "discount",
    };
  if (couponId.startsWith(AMOUNT_COUPON))
    return {
      amount_money: {
        amount: Number(couponId.slice(AMOUNT_COUPON.length)),
        currency,
      },
      name: "Discount",
      scope: "ORDER",
      uid: "discount",
    };
  throw new Error("That coupon was not made by this Square adapter");
};

const placeOf = (
  input: CreateCheckoutInput,
  address: Address | null,
): Place | null => {
  if (input.shipping?.mode === "collect" && address)
    return {
      country: address.country,
      postalCode: address.zip,
      state: address.state,
    };
  const known = input.taxAddress;

  return known
    ? {
        country: known.country,
        postalCode: known.postalCode,
        state: known.state,
      }
    : null;
};

const freightOf = ({ shipping }: CreateCheckoutInput) =>
  shipping && shipping.mode !== "none"
    ? {
        amount: shipping.flatAmountCents ?? 0,
        label: shipping.label ?? "Shipping",
      }
    : { amount: 0, label: "Shipping" };

const refundOf = (refund: SquareRefundBody | undefined): PaymentRefund => {
  const status = refund?.status ?? "PENDING";

  return {
    providerRefundId: refund?.id ?? "",
    status:
      status === "COMPLETED"
        ? "succeeded"
        : status === "PENDING"
          ? "pending"
          : "failed",
  };
};

export const createSquarePayments = (config: SquarePaymentsConfig) => {
  const request = createSquareRequest(config);
  const { store } = config;

  const orderBody = (
    { id, input }: Pick<SquareCheckoutRecord, "id" | "input">,
    address: Address | null,
  ) => {
    const currency = (input.currency ?? DEFAULT_CURRENCY).toUpperCase();
    const place = input.automaticTax ? placeOf(input, address) : null;
    const taxes = new Map<
      string,
      { name: string; percentage: string; scope: string; uid: string }
    >();
    const taxUid = (line: Pick<CheckoutLineItem, "name" | "taxCode">) => {
      const rate = place ? config.taxRule?.(line, place) : null;
      if (!rate || rate.percent <= 0) return null;
      const uid = `tax-${rate.percent}`;
      taxes.set(uid, {
        name: rate.name,
        percentage: String(rate.percent),
        scope: "LINE_ITEM",
        uid,
      });

      return uid;
    };
    const lines = input.lineItems.map((line, index) => ({
      line,
      tax: taxUid(line),
      uid: `line-${index}`,
    }));
    const goods = lines.reduce(
      (sum, { line }) => sum + line.amountCents * line.quantity,
      0,
    );
    const freight = freightOf(input);
    // Freight is taxed the way the goods in the box are: when only some of
    // them are, only that share of the freight is.
    const shares = new Map<string | null, number>();
    for (const { line, tax } of lines)
      shares.set(
        tax,
        (shares.get(tax) ?? 0) + line.amountCents * line.quantity,
      );
    let left = freight.amount;
    const portions = [...shares].map(([tax, value], index, all) => {
      const amount =
        index === all.length - 1 || goods === 0
          ? left
          : Math.round((freight.amount * value) / goods);
      left -= amount;

      return { amount, tax };
    });
    const discount = couponDiscount(input.couponId, currency);

    return {
      ...(discount ? { discounts: [discount] } : {}),
      line_items: lines.map(({ line, tax, uid }) => ({
        ...(tax ? { applied_taxes: [{ tax_uid: tax }] } : {}),
        base_price_money: { amount: line.amountCents, currency },
        name: line.name.slice(0, NAME_LIMIT),
        ...(line.description
          ? { note: line.description.slice(0, NAME_LIMIT) }
          : {}),
        quantity: String(line.quantity),
        uid,
      })),
      location_id: config.locationId,
      metadata: { checkout: id },
      reference_id: id.slice(0, REFERENCE_LIMIT),
      service_charges: portions
        .filter(({ amount }) => amount > 0)
        .map(({ amount, tax }, index) => ({
          amount_money: { amount, currency },
          ...(tax ? { applied_taxes: [{ tax_uid: tax }] } : {}),
          calculation_phase: "SUBTOTAL_PHASE",
          name: freight.label,
          taxable: Boolean(tax),
          uid: `freight-${index}`,
        })),
      taxes: [...taxes.values()],
    };
  };

  const totalsOf = (
    order: SquareOrder,
    input: CreateCheckoutInput,
  ): CheckoutTotals => ({
    discountCents: order.total_discount_money?.amount ?? 0,
    shippingCents: order.total_service_charge_money?.amount ?? 0,
    subtotalCents: input.lineItems.reduce(
      (sum, line) => sum + line.amountCents * line.quantity,
      0,
    ),
    taxCents: order.total_tax_money?.amount ?? 0,
  });
  const dueOf = (totals: CheckoutTotals) =>
    totals.subtotalCents -
    totals.discountCents +
    totals.shippingCents +
    totals.taxCents;

  const sessionOf = (record: SquareCheckoutRecord): CheckoutSession => {
    const { buyer, input, totals } = record;
    const paid = record.status === "complete";
    const known = totals ?? {
      discountCents: 0,
      shippingCents: 0,
      subtotalCents: 0,
      taxCents: 0,
    };

    return {
      amountTotalCents: totals ? dueOf(totals) : null,
      currency: (input.currency ?? DEFAULT_CURRENCY).toLowerCase(),
      customerEmail: buyer?.email ?? null,
      customerName: buyer?.address?.name ?? null,
      id: record.id,
      lineItems: input.lineItems.map((line) => ({
        amountTotalCents: line.amountCents * line.quantity,
        name: line.name,
        quantity: line.quantity,
      })),
      metadata: input.metadata ?? {},
      paymentReferenceId: record.paymentId,
      paymentStatus: paid ? "paid" : "unpaid",
      shippingAddress: buyer?.address
        ? { ...buyer.address, phone: buyer.address.phone ?? buyer.phone }
        : null,
      status: paid ? "complete" : "open",
      totals: known,
    };
  };

  const need = async (id: string) => {
    const record = await store.read(id);
    if (!record) throw new Error("That checkout does not exist");

    return record;
  };

  /** Who paid on Square's own page, where they told Square and not us. */
  const buyerFrom = async (
    order: SquareOrder,
    paymentId: string,
  ): Promise<SquareBuyer> => {
    const { payment } = await request<{ payment?: SquarePaymentBody }>(
      `/v2/payments/${encodeURIComponent(paymentId)}`,
    );
    const recipient = order.fulfillments?.find(
      (entry) => entry.shipment_details?.recipient?.address,
    )?.shipment_details?.recipient;
    const place = recipient?.address;

    return {
      address: place
        ? {
            city: place.locality ?? "",
            country: place.country ?? "US",
            name: recipient?.display_name ?? "",
            phone: recipient?.phone_number ?? null,
            state: place.administrative_district_level_1 ?? "",
            street1: place.address_line_1 ?? "",
            street2: place.address_line_2 ?? null,
            zip: place.postal_code ?? "",
          }
        : null,
      email: payment?.buyer_email_address ?? "",
      phone: recipient?.phone_number ?? null,
    };
  };

  /** Square's word on whether an order has been paid, written down if so. */
  const settle = async (record: SquareCheckoutRecord) => {
    if (record.status === "complete" || !record.orderId) return record;
    const { order } = await request<{ order?: SquareOrder }>(
      `/v2/orders/${encodeURIComponent(record.orderId)}`,
    );
    if (!order) return record;
    const paymentId =
      order.tenders?.find((tender) => tender.payment_id)?.payment_id ?? null;
    const paid = paymentId
      ? order.net_amount_due_money?.amount === 0
      : order.state === "COMPLETED";
    if (!paid) return record;
    const change = {
      buyer:
        record.buyer ?? (paymentId ? await buyerFrom(order, paymentId) : null),
      paymentId,
      status: "complete",
      totals: totalsOf(order, record.input),
    } as const;
    await store.update(record.id, change);

    return { ...record, ...change };
  };

  /** Take the record for one payment attempt. A tab that died mid-payment
   *  must not lock the order for good, so a stale hold is checked with Square
   *  and taken over. */
  const claim = async (record: SquareCheckoutRecord) => {
    if (await store.update(record.id, { status: "paying" }, "open")) return;
    const settled = await settle(await need(record.id));
    if (settled.status === "complete")
      throw new SquarePaymentError(
        "ALREADY_PAID",
        "This order is already paid.",
      );
    const age = Date.now() - settled.updatedAt.getTime();
    if (settled.status === "paying" && age > STALE_PAYING_MS) {
      await store.update(record.id, { status: "open" }, "paying");
      if (await store.update(record.id, { status: "paying" }, "open")) return;
    }
    throw new SquarePaymentError(
      "IN_PROGRESS",
      "This payment is already going through. Give it a moment.",
    );
  };

  const priceCheckout = async (id: string, address: Address | null = null) => {
    const record = await need(id);
    const { order } = await request<{ order?: SquareOrder }>(
      "/v2/orders/calculate",
      { body: { order: orderBody(record, address) }, method: "POST" },
    );
    const totals = totalsOf(order ?? {}, record.input);

    return { totalCents: dueOf(totals), totals };
  };

  /** Charge the order. Nothing left to charge (a gift card covered it) still
   *  has to be closed, or Square keeps it open. */
  const charge = async (
    id: string,
    order: SquareOrder,
    input: SquarePayInput,
  ) => {
    if (order.total_money?.amount === 0) {
      await request(`/v2/orders/${encodeURIComponent(order.id ?? "")}/pay`, {
        body: { idempotency_key: await digest(`${id}:free`), payment_ids: [] },
        method: "POST",
      });

      return null;
    }
    const { payment } = await request<{ payment?: SquarePaymentBody }>(
      "/v2/payments",
      {
        body: {
          amount_money: order.total_money,
          autocomplete: true,
          buyer_email_address: input.email,
          idempotency_key: await digest(`${id}:pay:${input.sourceId}`),
          location_id: config.locationId,
          order_id: order.id,
          reference_id: id.slice(0, REFERENCE_LIMIT),
          source_id: input.sourceId,
        },
        method: "POST",
      },
    );
    if (payment?.status !== "COMPLETED")
      throw new Error(`Square payment is ${payment?.status ?? "unknown"}`);

    return payment.id ?? null;
  };

  const payCheckout = async (id: string, input: SquarePayInput) => {
    const record = await need(id);
    if (record.status === "complete") return sessionOf(record);
    if (record.input.shipping?.mode === "collect" && !input.address)
      throw new SquarePaymentError(
        "ADDRESS_REQUIRED",
        "Tell us where to send it.",
      );
    await claim(record);
    const buyer: SquareBuyer = {
      address: input.address,
      email: input.email,
      phone: input.phone,
    };
    // Whether the card may have been charged. Until it may have, any failure
    // reopens the order; after, only Square can say, so `settle` asks it.
    let charging = false;
    try {
      const body = orderBody(record, input.address);
      const { order } = await request<{ order?: SquareOrder }>("/v2/orders", {
        body: {
          idempotency_key: await digest(`${id}:order:${JSON.stringify(body)}`),
          order: body,
        },
        method: "POST",
      });
      if (!order?.id) throw new Error("Square did not return an order");
      const totals = totalsOf(order, record.input);
      await store.update(id, { buyer, orderId: order.id, totals });
      charging = true;
      const paymentId = await charge(id, order, input);
      const change = {
        paymentId,
        status: "complete",
      } as const;
      await store.update(id, change);

      return sessionOf({
        ...record,
        ...change,
        buyer,
        orderId: order.id,
        totals,
      });
    } catch (error) {
      const decline = declineFor(error);
      // Square answering "no" is certain. Silence, or Square itself falling
      // over, is not: the card may have been charged.
      const certain =
        !charging ||
        (error instanceof SquareRequestError &&
          error.status >= CLIENT_ERROR_STATUS &&
          error.status < SERVER_ERROR_STATUS);
      if (certain) await store.update(id, { status: "open" }, "paying");
      else {
        const settled = await settle(await need(id)).catch(() => null);
        if (settled?.status === "complete") return sessionOf(settled);
      }
      throw decline ?? error;
    }
  };

  const createHostedLink = async (
    record: SquareCheckoutRecord,
    successUrl: string,
  ) => {
    const { payment_link: link } = await request<{
      payment_link?: { order_id?: string; url?: string };
    }>("/v2/online-checkout/payment-links", {
      body: {
        checkout_options: {
          ask_for_shipping_address: record.input.shipping?.mode === "collect",
          redirect_url: successUrl.replaceAll(SESSION_PLACEHOLDER, record.id),
        },
        idempotency_key: record.id,
        order: orderBody(record, null),
      },
      method: "POST",
    });
    if (!link?.url || !link.order_id)
      throw new Error("Square did not return a payment link");
    await store.update(record.id, { orderId: link.order_id });

    return link.url;
  };

  const paymentsFor = async (sessionId: string) => {
    const record = await settle(await need(sessionId));
    if (!record.paymentId) throw new Error("That checkout has not been paid");

    return { paymentId: record.paymentId, record };
  };

  const provider: PaymentProvider = {
    name: "square",
    async createCheckout(input) {
      if (input.mode === "subscription")
        throw new Error("Square checkout does not take subscriptions here");
      if (input.uiMode === "embedded")
        throw new Error("Square has no embedded page; use elements or hosted");
      const record: SquareCheckoutRecord = {
        buyer: null,
        id: `sq_${crypto.randomUUID().replaceAll("-", "")}`,
        input,
        orderId: null,
        paymentId: null,
        status: "open",
        totals: null,
        updatedAt: new Date(),
      };
      await store.create(record);
      if (input.uiMode === "elements")
        return { clientSecret: record.id, id: record.id, url: null };

      return {
        clientSecret: null,
        id: record.id,
        url: await createHostedLink(record, input.successUrl ?? ""),
      };
    },
    // The coupon is its own description, so there is nothing to look up later.
    async createCoupon({ amountOffCents, percentOff }) {
      return percentOff
        ? `${PERCENT_COUPON}${Math.min(PERCENT, percentOff)}`
        : `${AMOUNT_COUPON}${Math.max(0, Math.round(amountOffCents ?? 0))}`;
    },
    async refundBySession(sessionId, idempotencyKey, amountCents) {
      const { paymentId, record } = await paymentsFor(sessionId);
      const { refund } = await request<{ refund?: SquareRefundBody }>(
        "/v2/refunds",
        {
          body: {
            amount_money: {
              amount: amountCents ?? (record.totals ? dueOf(record.totals) : 0),
              currency: (
                record.input.currency ?? DEFAULT_CURRENCY
              ).toUpperCase(),
            },
            idempotency_key: await digest(idempotencyKey),
            payment_id: paymentId,
          },
          method: "POST",
        },
      );

      return refundOf(refund);
    },
    async retrieveCheckout(sessionId) {
      return sessionOf(await settle(await need(sessionId)));
    },
    async retrieveRefund(providerRefundId) {
      const { refund } = await request<{ refund?: SquareRefundBody }>(
        `/v2/refunds/${encodeURIComponent(providerRefundId)}`,
      );

      return refundOf(refund);
    },
    async verifyWebhook(payload, signature): Promise<WebhookEvent> {
      await assertSquareSignature(config, payload, signature);
      const event = JSON.parse(payload) as {
        data?: { object?: { payment?: SquarePaymentBody } };
        event_id?: string;
        type?: string;
      };
      const payment = event.data?.object?.payment;
      const found = payment?.order_id
        ? await store.readByOrder(payment.order_id)
        : null;
      // A sale rung up at the counter is Square's business, not a checkout.
      const record = found ? await settle(found) : null;

      return {
        id: event.event_id ?? "",
        isComplete: record?.status === "complete",
        isFailed: false,
        session: record
          ? sessionOf(record)
          : {
              amountTotalCents: null,
              currency: null,
              customerEmail: null,
              customerName: null,
              id: "",
              lineItems: [],
              metadata: {},
              paymentStatus: null,
              shippingAddress: null,
              status: null,
              totals: {
                discountCents: 0,
                shippingCents: 0,
                subtotalCents: 0,
                taxCents: 0,
              },
            },
        type: event.type ?? "",
      };
    },
  };

  /** What Square kept from this sale. Null until Square has worked it out,
   *  which can be a little after the sale. */
  const retrieveFees = async (sessionId: string) => {
    const { paymentId, record } = await paymentsFor(sessionId);
    const { payment } = await request<{ payment?: SquarePaymentBody }>(
      `/v2/payments/${encodeURIComponent(paymentId)}`,
    );
    const fees = payment?.processing_fee;
    if (!fees?.length) return null;

    return {
      currency: (record.input.currency ?? DEFAULT_CURRENCY).toLowerCase(),
      feeCents: fees.reduce(
        (sum, fee) => sum + (fee.amount_money?.amount ?? 0),
        0,
      ),
      occurredAt: new Date(payment?.updated_at ?? Date.now()),
      paymentId,
    };
  };

  return { ...provider, payCheckout, priceCheckout, retrieveFees };
};
export type SquarePayments = ReturnType<typeof createSquarePayments>;
