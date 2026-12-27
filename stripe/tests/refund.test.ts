import { expect, test } from "bun:test";
import type { PaymentProvider } from "@absolutejs/commerce";
import Stripe from "stripe";
import { createStripePayment } from "../src";

test("a partial refund reports the amount Stripe returned", async () => {
  const sent: string[] = [];
  const provider = createStripePayment({
    secretKey: "sk_test_fixture",
    webhookSecrets: ["whsec_fixture"],
    httpClient: Stripe.createFetchHttpClient(async (input, init) => {
      const url = String(input);
      if (url.includes("/checkout/sessions/"))
        return Response.json({ id: "cs_one", payment_intent: "pi_one" });
      if (init?.method === "POST") sent.push(String(init.body));

      return Response.json({ id: "re_one", amount: 400, status: "pending" });
    }),
  });
  const refund = await provider.refundBySession("cs_one", "return-one", 400);
  const read = await provider.retrieveRefund("re_one");

  expect(sent[0]).toContain("amount=400");
  expect(refund).toEqual({
    amountCents: 400,
    providerRefundId: "re_one",
    status: "pending",
  });
  expect(read).toEqual(refund);
  // Still usable wherever the provider-neutral contract is expected.
  const neutral: PaymentProvider = provider;
  expect(neutral.refundBySession).toBe(provider.refundBySession);
});
