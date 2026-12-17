import { expect, test } from "bun:test";
import Stripe from "stripe";
import { createStripePayment } from "../src";

test("signed checkout deliveries require settlement before fulfillment", async () => {
  const previous = "whsec_previous";
  const keys: number[] = [];
  const provider = createStripePayment({
    secretKey: "sk_test_fixture",
    webhookSecrets: ["whsec_current", previous],
    onWebhookSecretVerified: (i) => {
      keys.push(i);
    },
    httpClient: Stripe.createFetchHttpClient(async () =>
      Response.json({ data: [], has_more: false }),
    ),
  });
  for (const [
    type,
    payment_status,
    amount_total,
    complete,
    failed,
    status = "complete",
  ] of [
    ["completed", "unpaid", 500, false, false],
    ["completed", undefined, 500, false, false],
    ["completed", "paid", 500, true, false],
    ["completed", "no_payment_required", 0, true, false],
    ["completed", "no_payment_required", 500, false, false],
    ["async_payment_succeeded", "paid", 500, true, false],
    ["async_payment_succeeded", "unpaid", 500, false, false],
    ["async_payment_failed", "paid", 500, false, true],
    ["expired", "unpaid", 500, false, true],
    ["completed", "paid", 500, false, false, "expired"],
  ] as const) {
    const payload = JSON.stringify({
      id: "evt_example",
      type: "checkout.session." + type,
      data: {
        object: { id: "cs_example", status, payment_status, amount_total },
      },
    });
    const signature = await Stripe.webhooks.generateTestHeaderStringAsync({
      payload,
      secret: previous,
    });
    const event = await provider.verifyWebhook(payload, signature);
    expect(event.isComplete).toBe(complete);
    expect(event.isFailed).toBe(failed);
    expect(keys.at(-1)).toBe(1);
    await expect(
      provider.verifyWebhook(payload + " ", signature),
    ).rejects.toThrow();
  }
});
