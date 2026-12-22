// Stripe failures reach commerce health instead of being swallowed: a lost
// line-item lookup is never an order with no items, and an unreadable
// settlement is thrown with stripe-node's own error.
import { beforeEach, expect, test } from "bun:test";
import {
  clearCommerceHealthLog,
  createCommerceHealthChecks,
  watchCommerceProvider,
} from "@absolutejs/commerce/health";
import Stripe from "stripe";
import { createStripePayment } from "./index";

const payment = (answer: (url: URL) => Response | Promise<Response>) =>
  createStripePayment({
    httpClient: Stripe.createFetchHttpClient(async (input) =>
      answer(new URL(String(input))),
    ),
    maxNetworkRetries: 0,
    secretKey: "sk_test_synthetic",
    webhookSecret: "whsec_synthetic",
  } as never);

const session = {
  amount_total: 1000,
  currency: "usd",
  customer_details: null,
  id: "cs_1",
  metadata: {},
  object: "checkout.session",
};

beforeEach(() => clearCommerceHealthLog());

const paymentsCheck = async () =>
  createCommerceHealthChecks({ graceMs: 0 })
    .find((entry) => entry.name === "commerce_payments")
    ?.check();

const stripeError = (status: number, type: string, message: string) =>
  Response.json({ error: { message, type } }, { status });

test("the provider is named stripe", () => {
  expect(payment(() => Response.json({})).name).toBe("stripe");
});

test("a failed line-item lookup is thrown, never an order with no items", async () => {
  const watched = watchCommerceProvider(
    "payments",
    payment((url) =>
      url.pathname.endsWith("/line_items")
        ? stripeError(500, "api_error", "Something went wrong")
        : Response.json(session),
    ),
  );
  const error = await watched
    .retrieveCheckout("cs_1")
    .catch((thrown: unknown) => thrown);
  expect(error).toBeInstanceOf(Error);
  const result = await paymentsCheck();
  expect(result?.status).toBe("warn");
  expect(result?.message).toContain("(stripe)");
});

test("a settlement read with a refused key is thrown as credentials", async () => {
  const watched = watchCommerceProvider(
    "payments",
    payment(() =>
      stripeError(401, "invalid_request_error", "Invalid API Key provided"),
    ),
  );
  const error = await watched
    .readSettlement("cs_1")
    .catch((thrown: unknown) => thrown);
  expect(error).toBeInstanceOf(Error);
  // A refused key fails at once.
  expect((await paymentsCheck())?.status).toBe("fail");
});
