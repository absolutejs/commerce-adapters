import { describe, expect, test } from "bun:test";
import {
  createStripePayment,
  stripeDisputeEvidenceReconciliation,
  verifyStripeWebhookSigningSecret,
} from "./index";
import Stripe from "stripe";

describe("Stripe webhook secrets", () => {
  test("verifies a signing secret without a provider request", async () => {
    expect(await verifyStripeWebhookSigningSecret("whsec_canary")).toBe(true);
  });

  test("accepts an overlap secret and reports the matched version", async () => {
    const payload = JSON.stringify({
      data: {
        object: {
          amount: 2_500,
          currency: "usd",
          evidence_details: { due_by: null },
          id: "dp_overlap",
          payment_intent: "pi_overlap",
          reason: "fraudulent",
          status: "needs_response",
        },
      },
      id: "evt_overlap",
      object: "event",
      type: "charge.dispute.created",
    });
    const signature = await Stripe.webhooks.generateTestHeaderStringAsync({
      payload,
      secret: "whsec_previous",
    });
    let verifiedIndex = -1;
    const payment = createStripePayment({
      onWebhookSecretVerified: (index) => {
        verifiedIndex = index;
      },
      secretKey: "sk_test_network_free",
      webhookSecrets: ["whsec_current", "whsec_previous"],
    });

    const event = await payment.verifyEvent!(payload, signature);

    expect(event.kind).toBe("dispute");
    expect(verifiedIndex).toBe(1);
  });

  test("does not misclassify matched-version retention failure as a bad signature", async () => {
    const payload = JSON.stringify({
      data: { object: { id: "cs_retention" } },
      id: "evt_retention",
      object: "event",
      type: "checkout.session.expired",
    });
    const signature = await Stripe.webhooks.generateTestHeaderStringAsync({
      payload,
      secret: "whsec_current",
    });
    const payment = createStripePayment({
      onWebhookSecretVerified: () => {
        throw new Error("Secret-version retention failed");
      },
      secretKey: "sk_test_network_free",
      webhookSecrets: ["whsec_current", "whsec_previous"],
    });

    await expect(payment.verifyEvent!(payload, signature)).rejects.toThrow(
      "Secret-version retention failed",
    );
  });
});

describe("Stripe dispute evidence", () => {
  test("rejects combined text beyond Stripe's limit before a provider request", async () => {
    const payment = createStripePayment({
      secretKey: "sk_test_network_free",
      webhookSecret: "whsec_network_free",
    });

    await expect(
      payment.submitDisputeEvidence!({
        evidence: { uncategorizedText: "x".repeat(150_001) },
        files: [],
        idempotencyKey: "evidence-limit",
        providerDisputeId: "dp_network_free",
        submit: false,
      }),
    ).rejects.toThrow("150,000-character combined text limit");
  });

  test("reconciles matching staged and submitted provider evidence", () => {
    const staged = stripeDisputeEvidenceReconciliation(
      {
        evidence: {
          customer_communication: "file_customer",
          customer_name: "Ada Lovelace",
        },
        evidence_details: { has_evidence: true, submission_count: 0 },
        status: "needs_response",
      },
      {
        evidence: { customerName: "Ada Lovelace" },
        files: [
          { id: "attachment-customer", purpose: "customer_communication" },
        ],
        providerDisputeId: "dp_network_free",
        submit: false,
      },
    );
    const submitted = stripeDisputeEvidenceReconciliation(
      {
        evidence: { customer_name: "Ada Lovelace" },
        evidence_details: { has_evidence: true, submission_count: 1 },
        status: "under_review",
      },
      {
        evidence: { customerName: "Ada Lovelace" },
        files: [],
        providerDisputeId: "dp_network_free",
        submit: true,
      },
    );

    expect(staged).toEqual({
      applied: true,
      diagnostics: { hasEvidence: true, mismatches: [] },
      providerFileIds: { "attachment-customer": "file_customer" },
      providerStatus: "needs_response",
      submissionCount: 0,
      submitted: false,
    });
    expect(submitted.applied).toBe(true);
    expect(submitted.submitted).toBe(true);
  });

  test("does not reconcile mismatched text or missing files", () => {
    const result = stripeDisputeEvidenceReconciliation(
      {
        evidence: { customer_name: "Different customer" },
        evidence_details: { has_evidence: true, submission_count: 0 },
        status: "needs_response",
      },
      {
        evidence: { customerName: "Ada Lovelace" },
        files: [
          { id: "attachment-customer", purpose: "customer_communication" },
        ],
        providerDisputeId: "dp_network_free",
        submit: false,
      },
    );

    expect(result.applied).toBe(false);
    expect(result.diagnostics).toEqual({
      hasEvidence: true,
      mismatches: [
        { field: "customer_name", reason: "different", scope: "text" },
        {
          field: "customer_communication",
          reason: "missing",
          scope: "file",
        },
      ],
    });
  });
});

test("checkout uses the host HTTP client and preserves the idempotency key", async () => {
  let destination = "",
    key = "";
  const payment = createStripePayment({
    secretKey: "sk_test_synthetic",
    webhookSecret: "whsec_synthetic",
    httpClient: Stripe.createFetchHttpClient(async (input, init) => {
      destination = String(input);
      key = new Headers(init?.headers).get("idempotency-key") ?? "";
      return Response.json({
        id: "cs_synthetic",
        url: "https://checkout.stripe.com/c/pay/cs_synthetic",
        client_secret: null,
      });
    }),
  });
  const checkout = await payment.createCheckout({
    uiMode: "hosted",
    idempotencyKey: "purchase-synthetic",
    lineItems: [{ name: "Credits", amountCents: 1000, quantity: 1 }],
    successUrl: "https://example.com/success",
    cancelUrl: "https://example.com/cancel",
    automaticTax: false,
  });
  expect(new URL(destination).hostname).toBe("api.stripe.com");
  expect(key).toBe("purchase-synthetic");
  expect(checkout.id).toBe("cs_synthetic");
});

test("elements checkout asks Stripe for ui_mode elements with a return URL", async () => {
  let body = "";
  const payment = createStripePayment({
    secretKey: "sk_test_synthetic",
    webhookSecret: "whsec_synthetic",
    httpClient: Stripe.createFetchHttpClient(async (_input, init) => {
      body = String(init?.body ?? "");
      return Response.json({
        id: "cs_elements",
        url: null,
        client_secret: "cs_elements_secret_synthetic",
      });
    }),
  });
  const checkout = await payment.createCheckout({
    uiMode: "elements",
    lineItems: [{ name: "Tee", amountCents: 2500, quantity: 2 }],
    returnUrl: "https://example.com/return?session_id={CHECKOUT_SESSION_ID}",
    automaticTax: false,
  });
  const params = new URLSearchParams(body);
  expect(params.get("ui_mode")).toBe("elements");
  expect(params.get("return_url")).toBe(
    "https://example.com/return?session_id={CHECKOUT_SESSION_ID}",
  );
  expect(params.get("success_url")).toBeNull();
  expect(checkout.clientSecret).toBe("cs_elements_secret_synthetic");
});

test("readDispute looks up the exact live dispute and normalizes charge-only payments", async () => {
  const urls: string[] = [];
  const stripe = createStripePayment({
    secretKey: "sk_test_fixture",
    webhookSecret: "whsec_fixture",
    httpClient: Stripe.createFetchHttpClient(async (input) => {
      const path = new URL(String(input)).pathname;
      urls.push(path);
      return Response.json(
        path.endsWith("ch_test")
          ? { id: "ch_test", payment_intent: "pi_test" }
          : {
              id: "dp_test",
              charge: "ch_test",
              status: "won",
              currency: "usd",
              amount: 125,
              reason: "other",
              evidence_details: { due_by: null },
            },
      );
    }),
  });
  await expect(stripe.readDispute("../")).rejects.toThrow();
  expect(await stripe.readDispute("dp_test")).toEqual({
    providerDisputeId: "dp_test",
    providerPaymentId: "pi_test",
    status: "won",
    currency: "USD",
    amountCents: 125,
    reason: "other",
    evidenceDueAt: null,
  });
  await expect(stripe.readDispute("dp_other")).rejects.toThrow();
  expect(urls).toEqual([
    "/v1/disputes/dp_test",
    "/v1/charges/ch_test",
    "/v1/disputes/dp_other",
  ]);
});

test("signed renewal hints require live invoice, customer, price and period agreement", async () => {
  const secret = "whsec_test";
  const line = {
    quantity: 1,
    amount: 100,
    discount_amounts: [{ amount: 100 }],
    period: { start: 10, end: 20 },
    parent: {
      subscription_item_details: {
        subscription: "sub_a",
        subscription_item: "si_a",
        proration: false,
      },
    },
    pricing: { price_details: { price: "price_a" } },
  };
  const invoice = {
    id: "in_a",
    currency: "usd",
    status: "paid",
    amount_paid: 100,
    total: 100,
    amount_remaining: 0,
    customer: "cus_a",
    parent: { subscription_details: { subscription: "sub_a" } },
    lines: { data: [line], has_more: false },
  };
  const sub = {
    id: "sub_a",
    customer: "cus_a",
    status: "active",
    trial_start: 10,
    trial_end: 20,
    cancel_at_period_end: true,
    latest_invoice: invoice,
    items: {
      has_more: false,
      data: [
        {
          id: "si_a",
          price: { id: "price_a", currency: "usd", recurring: {} },
          quantity: 1,
          current_period_start: 10,
          current_period_end: 20,
        },
      ],
    },
  };
  const payment = createStripePayment({
    secretKey: "sk_test",
    webhookSecrets: [secret],
    httpClient: Stripe.createFetchHttpClient(async () => Response.json(sub)),
  });
  const payload = JSON.stringify({
    type: "invoice.paid",
    data: { object: invoice },
  });
  const sig = await Stripe.webhooks.generateTestHeaderStringAsync({
    payload,
    secret,
  });
  await expect(
    payment.verifySubscriptionEvent(payload, "bad"),
  ).rejects.toThrow();
  expect(await payment.verifySubscriptionEvent(payload, sig)).toBe("sub_a");
  await expect(payment.verifyEvent!(payload, sig)).rejects.toThrow();
  const read = () => payment.readSubscription("sub_a");
  expect(await read()).toMatchObject({ status: "paid", cancelAt: 20000 });
  invoice.customer = "other";
  await expect(read()).rejects.toThrow();
  invoice.customer = "cus_a";
  line.parent.subscription_item_details.proration = true;
  await expect(read()).rejects.toThrow();
  line.parent.subscription_item_details.proration = false;
  invoice.total = invoice.amount_paid = 0;
  expect((await read()).status).toBe("discounted");
  line.discount_amounts = [];
  await expect(read()).rejects.toThrow();
  for (const [state, status] of [
    ["trialing", "trial"],
    ["past_due", "failed"],
    ["canceled", "cancelled"],
  ] as const) {
    sub.status = state;
    expect((await read()).status).toBe(status);
  }
});
