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
    currency: "usd",
    discount_amounts: [] as { amount: number }[],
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
    amount_due: 100,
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
  line.discount_amounts = [{ amount: 100 }];
  invoice.total = invoice.amount_due = invoice.amount_paid = 0;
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

test("Stripe previews, rechecks and submits only the exact proration or a two-phase schedule", async () => {
  const now = Math.floor(Date.now() / 1000),
    start = now - 100,
    end = now + 100000;
  const old = {
    id: "price_old",
    currency: "usd",
    billing_scheme: "per_unit",
    recurring: { interval: "month", interval_count: 1, usage_type: "licensed" },
    unit_amount: 1000,
  };
  const price = { ...old, id: "price_new", unit_amount: 2000, active: true };
  const item = {
    id: "si_1",
    price: old,
    quantity: 1,
    current_period_start: start,
    current_period_end: end,
  };
  const invoice = {
    id: "in_old",
    status: "paid",
    amount_remaining: 0,
    amount_paid: 1000,
    total: 1000,
    amount_due: 1000,
    customer: "cus",
    parent: { subscription_details: { subscription: "sub_a" } },
  };
  const line = (amount: number, id: string) => ({
    amount,
    quantity: 1,
    currency: "usd",
    period: { start: now, end },
    parent: {
      subscription_item_details: {
        subscription: "sub_a",
        subscription_item: item.id,
        proration: true,
      },
    },
    pricing: { price_details: { price: id } },
  });
  const bill = {
    ...invoice,
    id: "in_upgrade",
    billing_reason: "subscription_update",
    currency: "usd",
    total: 500,
    amount_due: 500,
    amount_paid: 500,
    lines: {
      has_more: false,
      data: [line(-500, old.id), line(1000, price.id)],
    },
  };
  const sub = {
    id: "sub_a",
    customer: "cus",
    status: "active",
    metadata: { commerce_guard: "guard" },
    pause_collection: { behavior: "keep_as_draft" },
    collection_method: "charge_automatically",
    items: { data: [item], has_more: false },
    latest_invoice: invoice,
  };
  const phase = {
    start_date: start,
    end_date: end,
    items: [{ price: old.id, quantity: 1 }],
  };
  const schedule = {
    subscription: sub.id,
    id: "sub_sched_test",
    phases: [phase],
  };
  const writes: { url: string; body: URLSearchParams; key: string | null }[] =
    [];
  let failUpgrade = false;
  let previews = 0;
  const client = createStripePayment({
    webhookSecret: "whsec_test",
    secretKey: "sk_test",
    httpClient: Stripe.createFetchHttpClient(async (url, init) => {
      const u = new URL(String(url)).pathname;
      if (u.endsWith("/invoices")) return Response.json({ data: [] });
      const form = new URLSearchParams(String(init?.body));
      if (
        form.has("pause_collection") ||
        form.has("pause_collection[behavior]")
      ) {
        sub.pause_collection = form.has("pause_collection")
          ? null
          : { behavior: "keep_as_draft" };
        return Response.json(sub);
      }
      if (u.endsWith("/create_preview")) {
        previews++;
        if (price.unit_amount === 500) {
          const renewal = line(500, price.id);
          renewal.period = { start: end, end: end + 200 };
          renewal.parent.subscription_item_details.proration = false;
          return Response.json({
            ...bill,
            lines: { has_more: false, data: [renewal] },
          });
        }
        return Response.json(bill);
      }
      if (u.includes("/prices/")) return Response.json(price);
      if (init?.method === "POST") {
        if (failUpgrade)
          return Response.json(
            { error: { message: "declined", type: "invalid_request_error" } },
            { status: 400 },
          );
        writes.push({
          url: u,
          body: new URLSearchParams(String(init.body)),
          key: new Headers(init.headers).get("idempotency-key"),
        });
        if (u.endsWith("subscription_schedules"))
          return Response.json(schedule);
        if (u.endsWith("sub_sched_test"))
          return Response.json({
            ...schedule,
            phases: [
              phase,
              { start_date: end, items: [{ price: price.id, quantity: 1 }] },
            ],
          });
        return Response.json({ ...sub, latest_invoice: bill });
      }
      return Response.json(sub);
    }),
  });
  const r = {
    guardId: "guard",
    windowUntil: Date.now() + 60000,
    changeId: crypto.randomUUID(),
    subscriptionId: sub.id,
    providerCustomerId: "cus",
    oldPriceId: old.id,
    priceId: price.id,
    kind: "upgrade" as const,
    start: start * 1000,
    end: end * 1000,
    effectiveAt: now * 1000,
    invoiceId: invoice.id,
  };
  const q = await client.previewPlanChange(r);
  await expect(
    client.submitPlanChange({ ...r, windowUntil: undefined }, q),
  ).rejects.toThrow();
  expect(sub.pause_collection).toMatchObject({ behavior: "keep_as_draft" });
  expect(q).toEqual({ amount: 500, currency: "usd" });
  await expect(
    client.submitPlanChange(r, { ...q, amount: 400 }),
  ).rejects.toThrow();
  expect(writes.length).toBe(0);
  expect(await client.submitPlanChange(r, q)).toEqual({ reference: bill.id });
  expect(sub.pause_collection).toMatchObject({ behavior: "keep_as_draft" });
  expect(previews).toBe(4);
  const before = writes.length;
  await expect(
    client.submitPlanChange({ ...r, end: Date.now() + 86399000 }, q),
  ).rejects.toThrow();
  expect(writes.length).toBe(before);
  expect(writes[0]!.key).toContain(r.changeId);
  expect(writes[0]!.body.get("proration_date")).toBe(String(now));
  expect(writes[0]!.body.get("payment_behavior")).toBe("pending_if_incomplete");
  expect(writes[0]!.body.get("proration_behavior")).toBe("always_invoice");
  failUpgrade = true;
  await expect(
    client.submitPlanChange({ ...r, changeId: crypto.randomUUID() }, q),
  ).rejects.toThrow();
  expect(sub.pause_collection).toMatchObject({ behavior: "keep_as_draft" });
  failUpgrade = false;
  sub.latest_invoice = bill;
  item.price = price;
  expect(await client.inspectPlanChange(r, q)).toEqual({ reference: bill.id });
  expect(await client.readSubscription(sub.id)).toMatchObject({
    status: "paid",
    proration: { oldPriceId: old.id, effectiveAt: r.effectiveAt, amount: 500 },
  });
  bill.lines.data[0]!.amount = -499;
  await expect(client.readSubscription(sub.id)).rejects.toThrow();
  item.price = old;
  sub.latest_invoice = invoice;
  price.unit_amount = 500;
  const d = {
    ...r,
    changeId: crypto.randomUUID(),
    kind: "downgrade" as const,
    effectiveAt: r.end,
  };
  expect(
    await client.submitPlanChange(d, await client.previewPlanChange(d)),
  ).toEqual({ reference: schedule.id });
  expect(writes[1]!.body.get("from_subscription")).toBe("sub_a");
  expect(writes[2]!.body.get("phases[1][start_date]")).toBe(String(end));
  expect(writes[2]!.body.get("phases[1][items][0][price]")).toBe(price.id);
  expect(writes[2]!.body.get("end_behavior")).toBe("release");
  expect(writes[2]!.key).not.toBe(writes[1]!.key);
});

test("mapped renewal preserves named add-ons, taxes and discount identities across both phases", async () => {
  const start = Math.floor(Date.now() / 1000) - 100,
    end = start + 200;
  const price = (id: string, unit_amount: number) => ({
    id,
    unit_amount,
    active: true,
    billing_scheme: "per_unit",
    currency: "usd",
    recurring: { usage_type: "licensed", interval: "month", interval_count: 1 },
  });
  const old = price("price_high", 1000),
    next = price("price_low", 500),
    addon = price("price_extra", 100);
  const item = (id: string, p: typeof old, quantity: number) => ({
    id,
    price: p,
    quantity,
    current_period_start: start,
    current_period_end: end,
  });
  const member = { ...item("si_plan", old, 1), discounts: ["di_member"] };
  const extra = {
    ...item("si_extra", addon, 2),
    tax_rates: [{ id: "txr_extra" }],
  };
  const line = (
    i: typeof member | typeof extra,
    p: typeof old,
    off: number,
    amount: number,
    behavior: string,
  ) => ({
    quantity: i.quantity,
    currency: "usd",
    amount: p.unit_amount * i.quantity,
    discount_amounts: off ? [{ amount: off }] : [],
    period: { start, end },
    taxes: [{ tax_behavior: behavior, amount }],
    parent: {
      subscription_item_details: {
        subscription: "sub_a",
        subscription_item: i.id,
        proration: false,
      },
    },
    pricing: { price_details: { price: p.id } },
  });
  const invoice = {
    id: "in_old",
    status: "paid",
    currency: "usd",
    customer: "cus",
    amount_remaining: 0,
    total: 1100,
    amount_due: 1100,
    amount_paid: 1100,
    parent: { subscription_details: { subscription: "sub_a" } },
    total_taxes: [
      { amount: 100, tax_behavior: "exclusive" },
      { amount: 10, tax_behavior: "inclusive" },
    ],
    lines: {
      has_more: false,
      data: [
        line(extra, addon, 0, 10, "inclusive"),
        line(member, old, 200, 100, "exclusive"),
      ],
    },
  };
  const sub = {
    id: "sub_a",
    metadata: { commerce_guard: "guard" },
    pause_collection: { behavior: "keep_as_draft" },
    collection_method: "charge_automatically",
    customer: "cus",
    status: "active",
    items: { has_more: false, data: [extra, member] },
    default_tax_rates: [{ id: "txr_default" }],
    latest_invoice: invoice,
  };
  const mapping = {
    membershipItemId: member.id,
    addOns: [
      { name: "storage", itemId: extra.id, priceId: addon.id, quantity: 2 },
    ],
  };
  const phase = {
    start_date: start,
    end_date: end,
    default_tax_rates: sub.default_tax_rates,
    items: [
      { price: addon.id, quantity: 2, tax_rates: extra.tax_rates },
      { price: old.id, quantity: 1, discounts: [{ discount: "di_member" }] },
    ],
  };
  const schedule = { id: "sched_a", subscription: sub.id, phases: [phase] };
  const preview = {
    ...invoice,
    amount_due: 200,
    total: 200,
    total_taxes: [{ amount: 10, tax_behavior: "inclusive" }],
    lines: {
      has_more: false,
      data: [
        line(extra, addon, 0, 10, "inclusive"),
        line(member, next, 500, 0, "exclusive"),
      ].map((l) => ({ ...l, period: { start: end, end: end + 200 } })),
    },
  };
  let body = new URLSearchParams();
  const config = {
    secretKey: "sk_test",
    webhookSecret: "whsec_test",
    httpClient: Stripe.createFetchHttpClient(async (input, init) => {
      const u = new URL(String(input)).pathname;
      if (u.includes("/prices/")) return Response.json(next);
      if (u.endsWith("/create_preview")) return Response.json(preview);
      if (u.endsWith("/subscription_schedules")) return Response.json(schedule);
      if (u.endsWith("/sched_a")) {
        body = new URLSearchParams(String(init?.body));
        return Response.json({
          ...schedule,
          phases: [
            phase,
            {
              start_date: end,
              items: [
                { price: next.id, quantity: 1 },
                { price: addon.id, quantity: 2 },
              ],
            },
          ],
        });
      }
      return Response.json(sub);
    }),
  };
  await expect(
    createStripePayment(config).readSubscription(sub.id),
  ).rejects.toThrow();
  const client = createStripePayment({
    ...config,
    membershipItems: () => mapping,
  });
  expect(await client.readSubscription(sub.id)).toMatchObject({
    status: "paid",
    renewal: {
      amount: 1100,
      membershipAmount: 900,
      tax: 110,
      exclusiveTax: 100,
      discount: 200,
    },
  });
  const r = {
    guardId: "guard",
    windowUntil: Date.now() + 60000,
    changeId: crypto.randomUUID(),
    subscriptionId: sub.id,
    providerCustomerId: "cus",
    oldPriceId: old.id,
    priceId: next.id,
    kind: "downgrade" as const,
    start: start * 1000,
    end: end * 1000,
    effectiveAt: end * 1000,
    invoiceId: invoice.id,
  };
  const q = await client.previewPlanChange(r);
  expect(q).toMatchObject({
    amount: 200,
    membershipAmount: 0,
    tax: 10,
    discount: 500,
  });
  await expect(
    client.submitPlanChange(r, { ...q, itemKey: "foreign" }),
  ).rejects.toThrow();
  await client.submitPlanChange(r, q);
  for (const i of [0, 1]) {
    const prefix = "phases[" + i + "]";
    expect(body.get(prefix + "[items][0][price]")).toBe(addon.id);
    expect(body.get(prefix + "[items][0][quantity]")).toBe("2");
    expect(body.get(prefix + "[items][0][tax_rates][0]")).toBe("txr_extra");
    expect(body.get(prefix + "[items][1][discounts][0][discount]")).toBe(
      "di_member",
    );
    expect(body.get(prefix + "[default_tax_rates][0]")).toBe("txr_default");
  }
  extra.quantity = 3;
  await expect(client.readSubscription(sub.id)).rejects.toThrow();
  extra.quantity = 2;
  invoice.lines.data[1]!.discount_amounts = [{ amount: 1000 }];
  invoice.lines.data[1]!.taxes = [];
  invoice.total_taxes.shift();
  invoice.amount_paid = invoice.total = invoice.amount_due = 200;
  expect(await client.readSubscription(sub.id)).toMatchObject({
    status: "discounted",
    renewal: { membershipAmount: 0, amount: 200 },
  });
  invoice.lines.has_more = true;
  await expect(client.readSubscription(sub.id)).rejects.toThrow();
});
test("taxed prorations use embedded discounts once and require proof for zero charges", async () => {
  const line = (id: string, amount: number, tax: number) => ({
    amount,
    quantity: 1,
    currency: "usd",
    period: { start: 12, end: 20 },
    taxes: [{ amount: tax, tax_behavior: "exclusive" }],
    pricing: { price_details: { price: id } },
    parent: {
      subscription_item_details: {
        subscription: "sub_test",
        subscription_item: "si_plan",
        proration: true,
      },
    },
  });
  const invoice = {
    id: "in_plan",
    billing_reason: "subscription_update",
    customer: "cus",
    status: "paid",
    amount_due: 550,
    amount_paid: 550,
    total: 550,
    currency: "usd",
    amount_remaining: 0,
    automatic_tax: { enabled: true, status: "complete" },
    parent: { subscription_details: { subscription: "sub_test" } },
    total_taxes: [{ amount: 50, tax_behavior: "exclusive" }],
    lines: {
      has_more: false,
      data: [line("price_a", -400, -40), line("price_b", 900, 90)],
    },
  };
  const sub = {
    id: "sub_test",
    customer: "cus",
    status: "active",
    items: {
      has_more: false,
      data: [
        {
          id: "si_plan",
          price: { id: "price_b", currency: "usd", recurring: {} },
          quantity: 1,
          current_period_start: 10,
          current_period_end: 20,
        },
      ],
    },
    latest_invoice: invoice,
  };
  const client = createStripePayment({
    secretKey: "sk_test",
    webhookSecret: "whsec",
    httpClient: Stripe.createFetchHttpClient(async () => Response.json(sub)),
  });
  const read = () => client.readSubscription(sub.id);
  expect(await read()).toMatchObject({
    status: "paid",
    proration: { tax: 50, amount: 550 },
  });
  invoice.automatic_tax.status = "requires_location_inputs";
  await expect(read()).rejects.toThrow();
  invoice.automatic_tax.status = "complete";
  invoice.total_taxes[0]!.amount = 60;
  await expect(read()).rejects.toThrow();
  invoice.amount_due =
    invoice.amount_paid =
    invoice.total =
    invoice.total_taxes[0]!.amount =
      0;
  invoice.lines.data = [line("price_a", 0, 0), line("price_b", 0, 0)];
  await expect(read()).rejects.toThrow();
  Object.assign(invoice, {
    discounts: [
      {
        start: 5,
        subscription: "sub_test",
        source: { coupon: { percent_off: 100 } },
      },
    ],
  });
  expect(await read()).toMatchObject({
    status: "discounted",
    proration: { membershipAmount: 0, amount: 0 },
  });
});

test("renewal enrollment and invoice-only release recheck held totals", async () => {
  const sec = Math.floor(Date.now() / 1000);
  const sub = {
    id: "sub_safe",
    customer: "cus",
    status: "active",
    collection_method: "charge_automatically",
    metadata: {} as Record<string, string>,
    pause_collection: null as null | { behavior: string; resumes_at?: number },
    items: {
      has_more: false,
      data: [
        {
          id: "si_safe",
          price: { id: "price_safe", currency: "usd", recurring: {} },
          quantity: 1,
          current_period_start: sec - 100,
          current_period_end: sec + 100,
        },
      ],
    },
    latest_invoice: { id: "in_old", status: "paid" },
  };
  const writes: { path: string; body: URLSearchParams; key: string | null }[] =
    [];
  const stripe = createStripePayment({
    secretKey: "sk_test",
    webhookSecret: "whsec",
    httpClient: Stripe.createFetchHttpClient(async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (init?.method === "POST") {
        const body = new URLSearchParams(String(init.body));
        writes.push({
          path,
          body,
          key: new Headers(init.headers).get("idempotency-key"),
        });
        if (path.endsWith("/sub_safe")) {
          sub.pause_collection = {
            behavior: body.get("pause_collection[behavior]")!,
          };
          if (body.has("metadata[commerce_guard]"))
            sub.metadata.commerce_guard = body.get("metadata[commerce_guard]")!;
          return Response.json(sub);
        }
        if (path.endsWith("/finalize"))
          Object.assign(sub.latest_invoice, { status: "open" });
        else if (path.endsWith("/pay"))
          Object.assign(sub.latest_invoice, { attempted: true });
        else Object.assign(sub.latest_invoice, { auto_advance: true });
        return Response.json(sub.latest_invoice);
      }
      if (String(url).includes("/invoices?"))
        return Response.json({ data: [] });
      return Response.json(sub);
    }),
  });
  const bind = {
    guardId: "guard",
    subscriptionId: "sub_safe",
    providerCustomerId: "cus",
    priceId: "price_safe",
    currency: "usd",
  };
  await expect(
    stripe.armRenewals({ ...bind, providerCustomerId: "other" }),
  ).rejects.toThrow();
  await expect(
    stripe.armRenewals({ ...bind, priceId: "wrong" }),
  ).rejects.toThrow();
  expect(writes).toHaveLength(0);
  const armed = await stripe.armRenewals(bind);
  expect(armed.from).toBe((sec + 100) * 1000);
  expect(writes[0]!.body.get("pause_collection[behavior]")).toBe(
    "keep_as_draft",
  );
  await stripe.armRenewals(bind);
  expect(writes).toHaveLength(1);
  const cycle = { ...bind, start: armed.from };
  expect(await stripe.inspectRenewal(cycle)).toBeNull();
  const { setSystemTime } = await import("bun:test");
  setSystemTime(new Date(armed.from + 10));
  try {
    const item = sub.items.data[0]!;
    item.current_period_start = sec + 100;
    item.current_period_end = sec + 200;
    const line = {
      amount: 500,
      currency: "usd",
      quantity: 1,
      period: { start: sec + 100, end: sec + 200 },
      parent: {
        subscription_item_details: {
          subscription: sub.id,
          subscription_item: item.id,
          proration: false,
        },
      },
      pricing: { price_details: { price: item.price.id } },
    };
    const inv = {
      id: "in_new",
      attempted: false,
      billing_reason: "subscription_cycle",
      collection_method: "charge_automatically",
      status: "draft",
      currency: "usd",
      customer: "cus",
      auto_advance: false,
      total: 500,
      amount_due: 500,
      amount_remaining: 500,
      amount_paid: 0,
      parent: { subscription_details: { subscription: sub.id } },
      lines: { has_more: false, data: [line] },
    };
    sub.latest_invoice = inv;
    Object.assign(inv, { auto_advance: undefined });
    await expect(stripe.inspectRenewal(cycle)).rejects.toThrow();
    inv.auto_advance = false;
    const draft = (await stripe.inspectRenewal(cycle))!;
    Object.assign(inv, { attempted: undefined });
    await expect(stripe.inspectRenewal(cycle)).rejects.toThrow();
    inv.attempted = false;
    const automatic: boolean = draft.automatic;
    expect(automatic).toBe(false);
    await expect(
      stripe.advanceRenewal(cycle, draft, "release"),
    ).rejects.toThrow();
    await stripe.advanceRenewal(cycle, draft, "finalize");
    expect(writes[1]!.body.get("auto_advance")).toBe("false");
    expect(writes[1]!.path).toEndWith("/invoices/in_new/finalize");
    inv.amount_due = inv.amount_remaining = inv.total = line.amount = 520;
    await expect(
      stripe.advanceRenewal(cycle, draft, "release"),
    ).rejects.toThrow();
    const final = (await stripe.inspectRenewal(cycle))!;
    inv.customer = "other";
    await expect(
      stripe.advanceRenewal(cycle, final, "release"),
    ).rejects.toThrow();
    inv.customer = "cus";
    sub.pause_collection = { behavior: "keep_as_draft", resumes_at: sec + 200 };
    await expect(
      stripe.advanceRenewal(cycle, final, "release"),
    ).rejects.toThrow();
    sub.pause_collection = null;
    await stripe.restoreRenewals(bind);
    await stripe.advanceRenewal(cycle, final, "release");
    expect(writes.at(-1)!.body.get("off_session")).toBe("true");
    expect(writes.at(-1)!.path).toEndWith("/invoices/in_new/pay");
    expect(writes.at(-2)!.body.get("auto_advance")).toBe("true");
    expect(writes.at(-2)!.path).toEndWith("/invoices/in_new");
    expect(writes.at(-1)!.key).toContain("in_new");
    expect(sub.pause_collection).toMatchObject({ behavior: "keep_as_draft" });
    await expect(
      stripe.advanceRenewal(cycle, final, "release"),
    ).rejects.toThrow();
    expect(
      writes.filter((w) => w.body.get("auto_advance") === "true"),
    ).toHaveLength(1);
  } finally {
    setSystemTime();
  }
});
