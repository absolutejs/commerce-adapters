import { expect, test } from "bun:test";
import Stripe from "stripe";
import { createStripePayment } from "../src";
test("inspect the expanded charge before suggesting recovery", async () => {
  const charge = {
    payment_intent: "pi_test",
    currency: "usd",
    livemode: true,
    status: "succeeded",
    amount_captured: 500,
    paid: true,
    captured: true,
    disputed: false,
    refunded: false,
    amount_refunded: 0,
  };
  const intent = {
    id: "pi_test",
    currency: "usd",
    livemode: true,
    status: "succeeded",
    amount_received: 500,
    latest_charge: charge,
  };
  const session = {
    id: "cs_test",
    amount_total: 500,
    mode: "payment",
    payment_intent: intent,
    status: "complete",
    payment_status: "paid",
    currency: "usd",
    metadata: { ownerKey: "shop", checkoutIntentId: "intent" },
    livemode: true,
  };
  let data: unknown = session;
  const payment = createStripePayment({
    secretKey: "sk_test_local",
    webhookSecret: "whsec_test",
    httpClient: Stripe.createFetchHttpClient(async (url, init) => {
      expect(String(url)).toContain("payment_intent.latest_charge");
      expect(init?.method).toBe("GET");
      return Response.json(data);
    }),
  });
  const read = async (overrides: object) => {
    data = { ...session, ...overrides };
    return (await payment.readSettlement(session.id)).state;
  };
  expect(await read({})).toBe("paid");
  expect(await read({ payment_status: "unpaid" })).toBe("pending");
  expect(
    await read({
      payment_intent: null,
      amount_total: 0,
      payment_status: "no_payment_required",
    }),
  ).toBe("paid");
  for (const patch of [
    { disputed: true },
    { amount_refunded: 10 },
    { refunded: true },
  ])
    expect(
      await read({
        payment_intent: { ...intent, latest_charge: { ...charge, ...patch } },
      }),
    ).toBe("reversed");
  for (const patch of [
    { payment_intent: null },
    { id: "wrong" },
    { payment_intent: { ...intent, amount_received: 1 } },
    { payment_intent: { ...intent, latest_charge: "ch_test" } },
    {
      payment_intent: {
        ...intent,
        latest_charge: { ...charge, payment_intent: "pi_other" },
      },
    },
  ])
    expect(await read(patch)).toBe("ambiguous");
});
