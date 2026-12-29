import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { createMiCampPayment, type MiCampConfig } from "../src";
import { sqliteJournal } from "../src/sqlite";
const input = {
  idempotencyKey: "intent",
  uiMode: "elements",
  lineItems: [{ name: "Order", quantity: 2, amountCents: 250 }],
  metadata: { ownerKey: "shop" },
} as const;
const order = { ...input, lineItems: [...input.lineItems] };
function fixture() {
  const db = new Database(":memory:");
  const calls: { path: string; body: any; method: string }[] = [];
  const routes: Record<string, any> = {
    "/api/hosted-fields/token": { access_token: "single-use" },
  };
  const config: MiCampConfig = {
    environment: "sandbox",
    apiKey: "private",
    webhookSecret: "secret",
    terminalId: 8,
    dbaId: 9,
    origin: "https://shop.test",
    ownerKey: "shop",
    installationId: "install",
    currency: "USD",
    journal: sqliteJournal(db),
    transport: (async (url: string, options: RequestInit) => {
      const u = new URL(url),
        path = u.pathname + u.search;
      expect(u.host).toBe(
        path.startsWith("/api/")
          ? "sandbox.micampdashboard.com"
          : "sandbox-gateway.micampdashboard.com",
      );
      expect(options.redirect).toBe("error");
      expect(new Headers(options.headers).get("Authorization")).toBe(
        "Bearer private",
      );
      const body =
        typeof options.body === "string"
          ? JSON.parse(options.body)
          : options.body;
      calls.push({ path, body, method: options.method! });
      const r = routes[path];
      if (!r) throw Error("unexpected " + path);
      return Response.json(typeof r === "function" ? r(body) : r);
    }) as unknown as typeof fetch,
  };
  const p = createMiCampPayment(config);
  function paid(ref: string) {
    routes["/payments?filter[externalId][eq]=" + ref] = {
      items: [{ id: 7 }],
      _meta: { totalCount: 1 },
    };
    return (routes["/payment/7"] = {
      id: 7,
      externalId: ref,
      type: "Auth",
      terminal: { id: 8 },
      amount: "5.00",
      status: { status: "Approved" },
      captured: true,
      refunded: false,
      isRecurring: "No",
      history: [{ type: "Capture", amount: "5.00", id: 8 }],
      batch: { id: 1, batchedOn: "2026-01-01" },
    });
  }
  return { config, calls, routes, p, paid };
}
function event(action = "create", reference = 7, module = "transaction") {
  const e = {
    module,
    id: 123,
    action,
    date: "2026-01-01",
    data: { id: reference, amount: 9999, status: "Approved" },
  };
  const sig = createHash("sha512")
    .update("secret123" + module + action + e.date)
    .digest("hex");
  return [JSON.stringify(e), sig] as const;
}
test("same identity across processes reuses launch, mismatched quote rejected", async () => {
  const { p, calls, config } = fixture();
  const r = await p.createCheckout(order);
  expect(r.clientSecret).toBe("single-use");
  expect(await createMiCampPayment(config).createCheckout(order)).toEqual(r);
  expect(calls).toHaveLength(1);
  expect(calls[0].body).toMatchObject({
    terminal: 8,
    domain: config.origin,
    saveCard: "disabled",
    "3ds": true,
  });
  await expect(p.createCheckout({ ...order, lineItems: [] })).rejects.toThrow();
  await expect(
    p.createCheckout({ ...order, uiMode: "hosted" }),
  ).rejects.toThrow("identity_conflict");
  await expect(
    createMiCampPayment({ ...config, ownerKey: "other" }).retrieveCheckout(
      r.id,
    ),
  ).rejects.toThrow("unknown_reference");
});
test("embedded and hosted forms are provider origins with server totals", async () => {
  for (const uiMode of ["embedded", "hosted"] as const) {
    const { p, calls, routes } = fixture();
    routes["/api/gateway/hosted-form"] = {
      url: "https://sandbox.micampdashboard.com/gateway/public/form?x=1",
      code: "ignored",
    };
    const couponId = await p.createCoupon({ percentOff: 10 });
    const result = await p.createCheckout({
      ...order,
      uiMode,
      couponId,
      shipping: { mode: "charge", flatAmountCents: 20 },
    });
    expect(calls[0].body).toMatchObject({
      amount: 4.7,
      externalId: result.id,
      returnUrlNavigation: uiMode === "embedded" ? "self" : "top",
    });
    expect(result.clientSecret).toBeNull();
  }
});
test("refuses off-site links, unsupported tax, unsafe currency and missing shipping", async () => {
  const { p, routes } = fixture();
  routes["/api/gateway/hosted-form"] = {
    url: "https://other.test/gateway/public/form",
  };
  for (const patch of [
    { automaticTax: true },
    { currency: "EUR" },
    { mode: "subscription" as const },
    { shipping: { mode: "collect" as const, countries: ["US"] } },
    { returnUrl: "https://other.test" },
    { uiMode: "embedded" as const },
  ]) {
    await expect(p.createCheckout({ ...order, ...patch })).rejects.toThrow();
  }
});
test("signed notifications are hints, paid state requires unique exact provider capture", async () => {
  const { p, paid, routes } = fixture();
  const { id } = await p.createCheckout(order);
  const t = paid(id);
  await expect(p.verifyWebhook(event()[0], "0".repeat(128))).rejects.toThrow(
    "invalid_signature",
  );
  expect(await p.verifyEvent(...event())).toMatchObject({
    kind: "checkout",
    checkout: {
      isComplete: true,
      session: {
        amountTotalCents: 500,
        paymentReferenceId: "7",
        metadata: { checkoutIntentId: "intent" },
      },
    },
  });
  expect(await p.readSettlement(id)).toMatchObject({
    state: "paid",
    live: false,
    ownerKey: "shop",
  });
  for (const patch of [
    { terminal: { id: 1 } },
    { amount: "4.99" },
    { externalId: "wrong" },
    { refunded: true },
    { captured: false },
    { history: [] },
    { currency: "EUR" },
    { type: "Return" },
  ]) {
    routes["/payment/7"] = { ...t, ...patch };
    await expect(p.verifyWebhook(...event())).rejects.toThrow();
  }
  routes["/payment/7"] = {
    ...t,
    status: { status: "Decline" },
    captured: false,
  };
  expect((await p.verifyWebhook(...event())).isFailed).toBe(true);
  routes["/payments?filter[externalId][eq]=" + id]._meta.totalCount = 2;
  await expect(p.retrieveCheckout(id)).rejects.toThrow("ambiguous_payment");
});
test("concurrent refund requests issue one exact amount and recover via readback", async () => {
  const { p, paid, routes, calls } = fixture();
  const { id } = await p.createCheckout(order);
  paid(id);
  routes["/payment/7/refund"] = routes["/payment/12"] = {
    type: "Return",
    id: 12,
    terminal: { id: 8 },
    parent: { id: 7 },
    status: { status: "Approved" },
    amount: "1.15",
  };
  await Promise.allSettled([
    p.refundBySession(id, "r", 115),
    p.refundBySession(id, "r", 115),
  ]);
  const refund = await p.refundBySession(id, "r", 115);
  expect(refund).toEqual({
    amountCents: 115,
    status: "succeeded",
    providerRefundId: "12",
  });
  expect(await p.retrieveRefund("12")).toEqual(refund);
  expect(calls.filter((x) => x.path.endsWith("/refund"))).toHaveLength(1);
  await expect(p.refundBySession(id, "r", 116)).rejects.toThrow(
    "identity_conflict",
  );
});
test("ambiguous write stays claimed across restarts", async () => {
  const { p, paid, config, calls } = fixture();
  const { id } = await p.createCheckout(order);
  paid(id);
  await expect(p.refundBySession(id, "r")).rejects.toThrow("transport");
  await expect(
    createMiCampPayment(config).refundBySession(id, "r"),
  ).rejects.toThrow("reconciliation_required");
  expect(calls.filter((x) => x.path.endsWith("/refund"))).toHaveLength(1);
});
test("vault enrollment and schedule readback require active card and correct owner", async () => {
  const { p, calls, routes } = fixture();
  const path = "/api/customer-vault";
  routes[path] = routes[path + "/11"] = { id: 11, dba: { id: 9 } };
  routes[path + "/11/card/12"] = {
    id: 12,
    status: "Active",
    archived: "No",
    token: "saved",
  };
  routes["/api/customer-vault-card/form"] = {
    url: "https://sandbox.micampdashboard.com/customerVault/public/form?x",
  };
  const { customerId } = await p.beginEnrollment({
    idempotencyKey: "client",
    firstName: "A",
    lastName: "B",
    email: "a@example.com",
    returnUrl: "https://shop.test/done",
  });
  const schedule = {
    customerId,
    cardId: "12",
    name: "Monthly",
    amountCents: 2999,
    interval: "month" as const,
    start: "2027-01-01",
    end: "2027-12-31",
    maxPayments: 12,
    idempotencyKey: "plan",
  };
  const endpoint = path + "/11/recurring-payment";
  routes[endpoint] = (body: any) =>
    (routes[endpoint + "/13"] = {
      ...body,
      id: 13,
      status: "Active",
      archived: "No",
    });
  const result = await p.createSchedule(schedule);
  expect(result).toMatchObject({
    id: "13",
    active: true,
    cardId: "12",
    amountCents: 2999,
  });
  expect(await p.createSchedule(schedule)).toEqual(result);
  expect(calls.filter((x) => x.path === endpoint)).toHaveLength(1);
  expect(JSON.stringify(calls)).not.toContain("saved");
  routes[path + "/11/card/12"].status = "Expired";
  await expect(
    p.createSchedule({ ...schedule, idempotencyKey: "next" }),
  ).rejects.toThrow("inactive_card");
  routes[path + "/11"].dba.id = 42;
  await expect(p.retrieveSchedule("11", "13")).rejects.toThrow(
    "customer_mismatch",
  );
});
test("recurring notices remain review-only", async () => {
  const { p, paid } = fixture();
  paid("renewal").isRecurring = "Yes";
  expect(await p.verifyNotice(...event("reccuring"))).toEqual({
    kind: "renewal_review",
    captured: true,
    transactionId: "7",
    amountCents: 500,
  });
  await expect(p.verifyEvent(...event("reccuring"))).rejects.toThrow();
});
test("dispute stages and submits only for matching case", async () => {
  const { p, routes } = fixture();
  const path = "/api/reporting/chargeback/5";
  routes[path] = {
    id: 5,
    dba: { id: 9 },
    gateway: { id: 7 },
    reason: { code: "10.4" },
    status: "Lost",
    amount: "1.00",
    cases: [{ id: 6 }],
  };
  expect(
    await p.verifyEvent(...event("update", 5, "chargeback")),
  ).toMatchObject({
    kind: "dispute",
    dispute: { status: "lost", providerPaymentId: "7" },
  });
  routes["/api/attachment/upload/temporary"] = { id: "file" };
  routes[path + "/dispute/6/create"] = { disputeId: "abc" };
  routes[path + "/dispute/6/submit/abc"] = { id: 111 };
  await p.stageEvidence("5", "6", "stage", [
    new File(["test"], "test.pdf", { type: "application/pdf" }),
  ]);
  await expect(p.submitEvidence("5", "8", "stage")).rejects.toThrow(
    "unknown_case",
  );
  expect(await p.submitEvidence("5", "6", "stage")).toEqual({
    attachmentId: "111",
  });
});
test("ACH and payout projection omit account details", async () => {
  const { p, routes } = fixture();
  routes["/api/ach/2"] = {
    id: 2,
    dba: { id: 9 },
    amount: "1.12",
    routingNumber: "sensitive",
  };
  expect(await p.readAch("2")).toEqual({
    id: "2",
    amountCents: 112,
    status: null,
    memo: "",
  });
  routes[
    "/api/reporting/payouts/acq/9?filter[processingDate][gte]=2026-01-01&filter[processingDate][lte]=2026-02-01&page=1"
  ] = {
    _meta: { pageCount: 1 },
    items: [{ processingDate: "2026-01-01", deposit: 3, feeTotalAmount: 1 }],
  };
  expect(
    (await p.reports("payouts", "2026-01-01", "2026-02-01")).items,
  ).toHaveLength(1);
});
test("consented subscription freezes the plan, customer, and first card across callbacks", async () => {
  const { p, routes, calls } = fixture();
  const plan = {
    idempotencyKey: "member",
    name: "Plan",
    firstName: "A",
    lastName: "B",
    email: "a@example.com",
    returnUrl: "https://shop.test/done",
    amountCents: 1500,
    interval: "month" as const,
    start: "2027-01-01",
    end: "2027-12-31",
    maxPayments: 12,
    consentReference: "agreement",
  };
  routes["/api/customer-vault"] = routes["/api/customer-vault/1"] = {
    id: 1,
    dba: { id: 9 },
  };
  routes["/api/customer-vault-card/form"] = {
    url: "https://sandbox.micampdashboard.com/customerVault/public/form?data=a",
  };
  routes["/api/customer-vault/1/card/2"] = {
    id: 2,
    status: "Active",
    archived: "No",
  };
  const path = "/api/customer-vault/1/recurring-payment";
  routes[path] = (body: any) =>
    (routes[path + "/4"] = {
      ...body,
      id: 4,
      status: "Active",
      archived: "No",
    });
  await expect(
    p.beginSubscription({ ...plan, consentReference: "" }),
  ).rejects.toThrow("consent_required");
  const { enrollmentId } = await p.beginSubscription(plan);
  await expect(
    p.beginSubscription({ ...plan, amountCents: 99 }),
  ).rejects.toThrow("identity_conflict");
  await expect(p.finishSubscription(enrollmentId, "9", "2")).rejects.toThrow(
    "enrollment_mismatch",
  );
  expect(await p.finishSubscription(enrollmentId, "1", "2")).toMatchObject({
    amountCents: 1500,
    id: "4",
  });
  await p.finishSubscription(enrollmentId, "1", "2");
  expect(calls.filter((x) => x.path === path)).toHaveLength(1);
});
test("capture readback and saved-card authorization stay scoped", async () => {
  const { p, routes, paid } = fixture();
  routes["/api/customer-vault/1"] = { id: 1, dba: { id: 9 } };
  routes["/api/customer-vault/1/card/2"] = {
    id: 2,
    status: "Active",
    archived: "No",
    token: "vault-token",
  };
  routes["/payment/auth"] = (body: any) => ({
    ...body,
    type: "Auth",
    id: 7,
    status: { status: "Approved" },
    captured: false,
  });
  const auth = await p.paySavedCard({
    customerId: "1",
    cardId: "2",
    amountCents: 500,
    idempotencyKey: "auth",
    authorizeOnly: true,
  });
  const t = paid(auth.externalId);
  routes["/payment/7"] = { ...t, captured: false, history: [] };
  routes["/payment/7/capture"] = () => {
    routes["/payment/7"] = t;
    return { amount: "5.00" };
  };
  expect(await p.capture("7", "capture", 500)).toEqual({
    transactionId: "7",
    amountCents: 500,
  });
});
test("production requires explicit readiness confirmation", () => {
  const { config } = fixture();
  expect(() =>
    createMiCampPayment({ ...config, environment: "production" }),
  ).toThrow("production_not_verified");
});
