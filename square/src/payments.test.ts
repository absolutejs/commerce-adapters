import { describe, expect, test } from "bun:test";
import type { Address, CreateCheckoutInput } from "@absolutejs/commerce";
import {
  createSquarePayments,
  type SquareCheckoutRecord,
  type SquareCheckoutStore,
} from "./index";

const answer = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status });
const refuse = (code: string, category = "PAYMENT_METHOD_ERROR") =>
  answer({ errors: [{ category, code, detail: code }] }, 400);

const memoryStore = () => {
  const records = new Map<string, SquareCheckoutRecord>();
  const store: SquareCheckoutStore = {
    create: async (record) => {
      records.set(record.id, record);
    },
    read: async (id) => records.get(id) ?? null,
    readByOrder: async (orderId) =>
      [...records.values()].find((record) => record.orderId === orderId) ??
      null,
    update: async (id, change, from) => {
      const record = records.get(id);
      if (!record || (from && record.status !== from)) return false;
      records.set(id, { ...record, ...change, updatedAt: new Date() });

      return true;
    },
  };

  return { records, store };
};

type Sent = { body: any; path: string };
type Money = { amount: number };

/** Enough of Square to add up an order the way it does. */
const addUp = (order: any) => {
  const goods = order.line_items.map((line: any) => ({
    amount: line.base_price_money.amount * Number(line.quantity),
    tax: line.applied_taxes?.[0]?.tax_uid,
  }));
  const subtotal = goods.reduce(
    (sum: number, line: Money) => sum + line.amount,
    0,
  );
  const [discount] = order.discounts ?? [];
  const off = discount?.percentage
    ? Math.round((subtotal * Number(discount.percentage)) / 100)
    : (discount?.amount_money?.amount ?? 0);
  const freight = order.service_charges.map((entry: any) => ({
    amount: entry.amount_money.amount,
    tax: entry.applied_taxes?.[0]?.tax_uid,
  }));
  const rateOf = (uid: string | undefined) =>
    Number(
      order.taxes.find((entry: any) => entry.uid === uid)?.percentage ?? 0,
    ) / 100;
  const tax = Math.round(
    [...goods, ...freight].reduce(
      (sum, line) => sum + line.amount * rateOf(line.tax),
      0,
    ),
  );
  const shipping = freight.reduce(
    (sum: number, entry: Money) => sum + entry.amount,
    0,
  );

  return {
    id: "order-1",
    total_discount_money: { amount: off },
    total_money: { amount: subtotal - off + shipping + tax, currency: "USD" },
    total_service_charge_money: { amount: shipping },
    total_tax_money: { amount: tax },
  };
};

const setup = (
  onPay: (sent: Sent) => Response | Promise<Response> = () =>
    answer({ payment: { id: "pay-1", status: "COMPLETED" } }),
  orderState: () => object = () => ({ id: "order-1" }),
) => {
  const sent: Sent[] = [];
  const { records, store } = memoryStore();
  const square = createSquarePayments({
    accessToken: "token",
    environment: "sandbox",
    fetchImpl: (async (url: string, init?: RequestInit) => {
      const call = {
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
        path: new URL(url).pathname,
      };
      sent.push(call);
      if (call.path === "/v2/orders" || call.path === "/v2/orders/calculate")
        return answer({ order: addUp(call.body.order) });
      if (call.path === "/v2/payments") return onPay(call);
      if (call.path.startsWith("/v2/payments/"))
        return answer({
          payment: {
            buyer_email_address: "link@example.test",
            processing_fee: [{ amount_money: { amount: 289 } }],
          },
        });
      if (call.path === "/v2/refunds")
        return answer({ refund: { id: "refund-1", status: "PENDING" } });
      if (call.path === "/v2/online-checkout/payment-links")
        return answer({
          payment_link: { order_id: "order-1", url: "https://square.link/u/1" },
        });

      return answer({ order: orderState() });
    }) as unknown as typeof fetch,
    locationId: "LOC",
    store,
    taxRule: (line, place) =>
      place.state === "NJ" && line.taxCode !== "clothing"
        ? { name: "NJ sales tax", percent: 6.625 }
        : null,
    webhookSignatureKey: "key",
    webhookUrl: "https://shop.test/hook",
  });

  return { records, sent, square, store };
};

const HOME: Address = {
  city: "Livingston",
  country: "US",
  name: "Pat Buyer",
  state: "NJ",
  street1: "1 Main St",
  zip: "07039",
};
const BUYER = { address: HOME, email: "pat@example.test", sourceId: "cnon-1" };
const CART: CreateCheckoutInput = {
  automaticTax: true,
  lineItems: [
    { amountCents: 2000, name: "Polo", quantity: 3, taxCode: "clothing" },
    { amountCents: 2000, name: "Tote", quantity: 1, taxCode: "bag" },
  ],
  metadata: { cart: "x".repeat(4000), spec_id: "spec-1" },
  shipping: { countries: ["US"], flatAmountCents: 800, mode: "collect" },
  uiMode: "elements",
};

describe("square online payments", () => {
  test("Square falling over mid-charge does not reopen the order", async () => {
    let paid = false;
    const { records, sent, square } = setup(
      () => {
        paid = true;

        return answer({ errors: [{ code: "INTERNAL_SERVER_ERROR" }] }, 503);
      },
      () => ({
        id: "order-1",
        net_amount_due_money: { amount: 0 },
        tenders: paid ? [{ payment_id: "pay-1" }] : [],
      }),
    );
    const { id } = await square.createCheckout({ ...CART, uiMode: "elements" });
    expect((await square.payCheckout(id, BUYER)).status).toBe("complete");
    expect(records.get(id)?.status).toBe("complete");
    await square.payCheckout(id, { ...BUYER, sourceId: "cnon-2" });
    expect(sent.filter(({ path }) => path === "/v2/payments").length).toBe(1);
  });

  test("an unclear answer keeps the order held, not payable again", async () => {
    const { records, sent, square } = setup(() =>
      answer({ errors: [{ code: "GATEWAY_TIMEOUT" }] }, 504),
    );
    const { id } = await square.createCheckout({ ...CART, uiMode: "elements" });
    await expect(square.payCheckout(id, BUYER)).rejects.toThrow();
    expect(records.get(id)?.status).toBe("paying");
    await expect(
      square.payCheckout(id, { ...BUYER, sourceId: "cnon-2" }),
    ).rejects.toMatchObject({ code: "IN_PROGRESS" });
    expect(sent.filter(({ path }) => path === "/v2/payments").length).toBe(1);
  });

  test("adds up goods, freight and only the tax that is owed", async () => {
    const { square } = setup();
    const { id } = await square.createCheckout(CART);
    // Tote 2000 plus its quarter of the freight, 200, at 6.625%.
    expect(await square.priceCheckout(id, HOME)).toEqual({
      totalCents: 8946,
      totals: {
        discountCents: 0,
        shippingCents: 800,
        subtotalCents: 8000,
        taxCents: 146,
      },
    });
    const away = await square.priceCheckout(id, { ...HOME, state: "PA" });
    expect(away.totals.taxCents).toBe(0);
  });

  test("charges exactly the order total and keeps the metadata", async () => {
    const { sent, square } = setup();
    const { id } = await square.createCheckout(CART);
    const session = await square.payCheckout(id, BUYER);
    const pay = sent.find(({ path }) => path === "/v2/payments");
    expect(pay?.body.amount_money.amount).toBe(8946);
    expect(session).toMatchObject({
      amountTotalCents: 8946,
      customerEmail: "pat@example.test",
      metadata: CART.metadata,
      paymentReferenceId: "pay-1",
      paymentStatus: "paid",
      shippingAddress: { zip: "07039" },
      status: "complete",
    });
    expect(JSON.stringify(sent)).not.toContain("xxxx");
  });

  test("two clicks charge once", async () => {
    const { sent, square } = setup(async () => {
      await Bun.sleep(20);

      return answer({ payment: { id: "pay-1", status: "COMPLETED" } });
    });
    const { id } = await square.createCheckout(CART);
    const results = await Promise.allSettled([
      square.payCheckout(id, BUYER),
      square.payCheckout(id, { ...BUYER, sourceId: "cnon-2" }),
    ]);
    expect(results.filter(({ status }) => status === "fulfilled")).toHaveLength(
      1,
    );
    expect(sent.filter(({ path }) => path === "/v2/payments")).toHaveLength(1);
  });

  test("a declined card says why and can be tried again", async () => {
    let tries = 0;
    const { square } = setup(() => {
      tries += 1;

      return tries === 1
        ? refuse("INSUFFICIENT_FUNDS")
        : answer({ payment: { id: "pay-2", status: "COMPLETED" } });
    });
    const { id } = await square.createCheckout(CART);
    await expect(square.payCheckout(id, BUYER)).rejects.toMatchObject({
      code: "INSUFFICIENT_FUNDS",
      name: "SquarePaymentError",
    });
    const session = await square.payCheckout(id, {
      ...BUYER,
      sourceId: "cnon-2",
    });
    expect(session.status).toBe("complete");
  });

  test("a lost answer is checked with Square before anything else", async () => {
    let paid = false;
    const { sent, square } = setup(
      () => {
        paid = true;
        throw new TypeError("connection reset");
      },
      () => ({
        ...addUp({
          line_items: [{ base_price_money: { amount: 8000 }, quantity: "1" }],
          service_charges: [],
          taxes: [],
        }),
        net_amount_due_money: { amount: paid ? 0 : 8000 },
        tenders: paid ? [{ payment_id: "pay-1" }] : [],
      }),
    );
    const { id } = await square.createCheckout(CART);
    const session = await square.payCheckout(id, BUYER);
    expect(session.status).toBe("complete");
    expect(sent.filter(({ path }) => path === "/v2/payments")).toHaveLength(1);
  });

  test("when nobody can say, the order stays locked", async () => {
    const { records, square } = setup(() => {
      throw new TypeError("connection reset");
    });
    const { id } = await square.createCheckout(CART);
    await expect(square.payCheckout(id, BUYER)).rejects.toThrow();
    expect(records.get(id)?.status).toBe("paying");
    await expect(square.payCheckout(id, BUYER)).rejects.toMatchObject({
      code: "IN_PROGRESS",
    });
  });

  test("needs an address when it ships", async () => {
    const { square } = setup();
    const { id } = await square.createCheckout(CART);
    await expect(
      square.payCheckout(id, { ...BUYER, address: null }),
    ).rejects.toMatchObject({ code: "ADDRESS_REQUIRED" });
  });

  test("coupons come off, and a free order is closed without a card", async () => {
    const { sent, square } = setup();
    const lineItems = [{ amountCents: 5000, name: "Polo", quantity: 1 }];
    const tenOff = await square.createCheckout({
      couponId: await square.createCoupon({ percentOff: 10 }),
      lineItems,
      uiMode: "elements",
    });
    expect((await square.priceCheckout(tenOff.id)).totalCents).toBe(4500);
    const free = await square.createCheckout({
      couponId: await square.createCoupon({ amountOffCents: 5000 }),
      lineItems,
      uiMode: "elements",
    });
    const session = await square.payCheckout(free.id, BUYER);
    expect(session.status).toBe("complete");
    expect(sent.some(({ path }) => path === "/v2/payments")).toBe(false);
    expect(sent.at(-1)?.path).toBe("/v2/orders/order-1/pay");
  });

  test("a payment link finds its buyer afterwards", async () => {
    const { sent, square } = setup(undefined, () => ({
      id: "order-1",
      net_amount_due_money: { amount: 0 },
      tenders: [{ payment_id: "pay-9" }],
    }));
    const link = await square.createCheckout({
      lineItems: [{ amountCents: 2500, name: "Gift card", quantity: 1 }],
      successUrl: "https://shop.test/done?s={CHECKOUT_SESSION_ID}",
      uiMode: "hosted",
    });
    expect(link.url).toBe("https://square.link/u/1");
    expect(sent.at(-1)?.body.checkout_options.redirect_url).toBe(
      `https://shop.test/done?s=${link.id}`,
    );
    expect(await square.retrieveCheckout(link.id)).toMatchObject({
      customerEmail: "link@example.test",
      paymentReferenceId: "pay-9",
      status: "complete",
    });
  });

  test("refunds the whole order or part of it", async () => {
    const { sent, square } = setup();
    const { id } = await square.createCheckout(CART);
    await expect(square.refundBySession(id, "r0")).rejects.toThrow("not been");
    await square.payCheckout(id, BUYER);
    await square.refundBySession(id, "r1");
    expect(sent.at(-1)?.body.amount_money.amount).toBe(8946);
    expect(await square.refundBySession(id, "r2", 500)).toEqual({
      providerRefundId: "refund-1",
      status: "pending",
    });
    expect(sent.at(-1)?.body.amount_money.amount).toBe(500);
  });

  test("reports what Square kept", async () => {
    const { square } = setup();
    const { id } = await square.createCheckout(CART);
    await square.payCheckout(id, BUYER);
    expect(await square.retrieveFees(id)).toMatchObject({
      currency: "usd",
      feeCents: 289,
      paymentId: "pay-1",
    });
  });

  test("a forged webhook is refused", async () => {
    const { square } = setup();
    await expect(square.verifyWebhook("{}", "nope")).rejects.toThrow(
      "did not match",
    );
  });
});
