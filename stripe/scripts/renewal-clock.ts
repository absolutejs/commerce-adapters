import Stripe from "stripe";
import { createStripePayment } from "../src/index";
import assert from "node:assert/strict";
const key = process.env.STRIPE_TEST_KEY;
if (!key || !/^(sk|rk)_test_/.test(key))
  throw Error("Provide a Stripe test key");
const api = new Stripe(key, { maxNetworkRetries: 1, timeout: 20000 });
const adapter = createStripePayment({
  secretKey: key,
  webhookSecret: "unused",
});
const now = Date.now;
const start = Math.floor(now() / 1000);
const label = "Commerce verification " + crypto.randomUUID();
const clock = await api.testHelpers.testClocks.create({
  name: label,
  frozen_time: start,
});
assert(!clock.livemode);
const cleanup: Array<() => Promise<unknown>> = [];
async function advance(frozen_time: number) {
  await api.testHelpers.testClocks.advance(clock.id, { frozen_time });
  for (let n = 0; n < 90; n++) {
    await Bun.sleep(2000);
    const c = await api.testHelpers.testClocks.retrieve(clock.id);
    if (c.status === "ready") {
      Date.now = () => frozen_time * 1000;
      return;
    }
    assert.equal(c.status, "advancing");
  }
  throw Error("Stripe clock stalled");
}
try {
  const product = await api.products.create({ name: label });
  cleanup.push(() => api.products.update(product.id, { active: false }));
  async function price(unit_amount: number) {
    const p = await api.prices.create({
      currency: "usd",
      unit_amount,
      product: product.id,
      recurring: { interval: "week" },
    });
    cleanup.unshift(() => api.prices.update(p.id, { active: false }));
    return p.id;
  }
  const low = await price(1000),
    high = await price(2000);
  async function fixture(priceId = low, trial = false) {
    const customer = await api.customers.create({
      test_clock: clock.id,
      payment_method: "pm_card_visa",
      invoice_settings: { default_payment_method: "pm_card_visa" },
    });
    const sub = await api.subscriptions.create({
      customer: customer.id,
      items: [{ price: priceId }],
      ...(trial ? { trial_end: start + 604800 } : {}),
    });
    const identity = {
      guardId: crypto.randomUUID(),
      subscriptionId: sub.id,
      providerCustomerId: customer.id,
      priceId,
      currency: "usd",
    };
    const armed = await adapter.armRenewals(identity);
    const proof = await adapter.readSubscription(sub.id);
    assert.equal(proof.status, trial ? "trial" : "paid");
    return { ...identity, start: armed.from };
  }
  if (process.argv.includes("--self-service")) {
    const member = await fixture();
    const r = { ...member, actionId: crypto.randomUUID(), end: member.start };
    assert.equal(await adapter.inspectMembershipCancellation(r), null);
    const setup = await adapter.startMembershipCard(r);
    await assert.rejects(adapter.verifyMembershipCard(r, setup.setupId));
    const intent = await api.setupIntents.confirm(setup.setupId, {
      payment_method: "pm_card_mastercard",
    });
    assert.equal(intent.status, "succeeded");
    await assert.rejects(
      adapter.applyMembershipCard(
        { ...r, actionId: crypto.randomUUID() },
        setup.setupId,
      ),
    );
    await adapter.verifyMembershipCard(r, setup.setupId);
    await adapter.applyMembershipCard(r, setup.setupId);
    await adapter.applyMembershipCard(r, setup.setupId);
    const customer = await api.customers.retrieve(r.providerCustomerId);
    assert(
      !customer.deleted &&
        customer.invoice_settings.default_payment_method !==
          intent.payment_method,
    );
    assert.equal(
      (await api.subscriptions.retrieve(r.subscriptionId))
        .default_payment_method,
      intent.payment_method,
    );
    console.log("Verified setup and subscription-only card replacement");
    for (const mode of ["period_end", "resume", "now"] as const) {
      await adapter.changeMembershipCancellation(
        { ...r, actionId: crypto.randomUUID() },
        mode,
      );
      const proof = await adapter.readSubscription(r.subscriptionId);
      if (mode === "now") assert.equal(proof.status, "cancelled");
      else assert.equal(proof.cancelAt, mode === "resume" ? null : r.end);
    }
    const invoices = await api.invoices.list({
      subscription: r.subscriptionId,
    });
    assert.equal(invoices.data.length, 1);
    assert.equal(invoices.data[0]?.amount_paid, 1000);
    console.log("Verified period end, resume and immediate cancellation");
  } else if (process.argv.includes("--recovery")) {
    const cancel = await fixture(),
      crash = await fixture();
    await api.subscriptions.update(cancel.subscriptionId, {
      cancel_at_period_end: true,
    });
    await api.subscriptions.update(crash.subscriptionId, {
      pause_collection: "",
    });
    await adapter.restoreRenewals(crash);
    await adapter.restoreRenewals(crash);
    await advance(start + 604810);
    assert.equal(
      (await adapter.readSubscription(cancel.subscriptionId)).status,
      "cancelled",
    );
    const draft = await adapter.inspectRenewal(crash);
    assert(draft && draft.status === "draft" && !draft.automatic);
    await adapter.advanceRenewal(crash, draft, "finalize");
    const open = await adapter.inspectRenewal(crash);
    assert(open && open.status === "open");
    await api.invoices.update(open.invoiceId, { auto_advance: true });
    const pending = await adapter.inspectRenewal(crash);
    if (pending?.paymentPending)
      await adapter.advanceRenewal(crash, open, "release");
    assert.equal((await api.invoices.retrieve(open.invoiceId)).status, "paid");
    await assert.rejects(adapter.advanceRenewal(crash, open, "release"));
    assert.equal(
      (await api.invoices.retrieve(open.invoiceId)).attempt_count,
      1,
    );
    console.log("Cancellation, restoration and interrupted release verified");
  } else if (process.argv.includes("--changes")) {
    const down = await fixture(high),
      up = await fixture(),
      tax = await fixture();
    const rate = await api.taxRates.create({
      display_name: "Commerce tax",
      inclusive: false,
      percentage: 10,
    });
    cleanup.push(() => api.taxRates.update(rate.id, { active: false }));
    await api.subscriptions.update(tax.subscriptionId, {
      default_tax_rates: [rate.id],
      proration_behavior: "none",
    });

    const bad = await api.paymentMethods.attach("pm_card_chargeCustomerFail", {
      customer: up.providerCustomerId,
    });
    await api.customers.update(up.providerCustomerId, {
      invoice_settings: { default_payment_method: bad.id },
    });
    await advance(start + 3600);
    async function change(c: typeof up, kind: "upgrade" | "downgrade") {
      const proof = await adapter.readSubscription(c.subscriptionId);
      assert(proof.status === "paid");
      const request = {
        ...c,
        changeId: crypto.randomUUID(),
        oldPriceId: c.priceId,
        priceId: kind === "upgrade" ? high : low,
        start: proof.start,
        end: proof.end,
        effectiveAt: kind === "upgrade" ? Date.now() : proof.end,
        windowUntil: Date.now() + 120000,
        invoiceId: proof.invoiceId,
        kind,
      };
      const quote = await adapter.previewPlanChange(request);
      console.log("Quote", kind, quote.amount);
      return await adapter.submitPlanChange(request, quote);
    }
    const schedule = await change(down, "downgrade");
    console.log("Scheduled downgrade");
    await change(up, "upgrade");
    const current = await api.subscriptions.retrieve(up.subscriptionId);
    assert(
      current.pending_update &&
        current.pause_collection?.behavior === "keep_as_draft" &&
        current.items.data[0]?.price.id === low,
    );
    console.log("Failed upgrade hold restored");
    await advance(start + 604810);

    const taxed = await adapter.inspectRenewal(tax);
    assert(
      taxed?.status === "draft" &&
        !taxed.automatic &&
        taxed.amount === 1100 &&
        taxed.tax === 100,
    );
    const renewal = await adapter.inspectRenewal({
      ...down,
      scheduleId: schedule.reference,
      priceId: low,
    });
    assert(
      renewal?.status === "draft" &&
        !renewal.automatic &&
        renewal.amount === 1000,
    );
    console.log("Tax and downgrade verified");
  } else {
    const paid = await fixture(),
      trial = await fixture(low, true),
      fail = await fixture();
    const card = await api.paymentMethods.attach("pm_card_chargeCustomerFail", {
      customer: fail.providerCustomerId,
    });
    await api.customers.update(fail.providerCustomerId, {
      invoice_settings: { default_payment_method: card.id },
    });
    console.log("Enrolled paid and trial memberships");
    await advance(start + 604810);
    for (const cycle of [paid, trial, fail]) {
      const draft = await adapter.inspectRenewal(cycle);
      assert(draft && draft.status === "draft" && !draft.automatic);
      await adapter.advanceRenewal(cycle, draft, "finalize");
      const open = await adapter.inspectRenewal(cycle);
      assert(open && open.status === "open" && !open.automatic);
      await adapter.advanceRenewal(cycle, open, "release");
      const released = await adapter.inspectRenewal(cycle);
      assert(released?.automatic || released?.status === "paid");
      const info = await api.invoices.retrieve(open.invoiceId);
      assert.equal(info.attempt_count, 1);
      if (cycle === fail) assert(info.next_payment_attempt && released?.failed);
      else assert.equal(info.status, "paid");
    }
    console.log("Released only finalized invoices");
    await advance(start + 604800 + 10800);
    for (const cycle of [paid, trial, fail]) {
      if (cycle === fail) {
        const failed = (
          await api.invoices.list({
            subscription: cycle.subscriptionId,
            limit: 1,
          })
        ).data[0]!;
        assert(
          failed.next_payment_attempt &&
            failed.attempt_count === 1 &&
            failed.auto_advance,
        );
        const binding = {
          ...cycle,
          end: cycle.start,
          actionId: crypto.randomUUID(),
        };
        assert.equal(
          await adapter.inspectMembershipCancellation(binding),
          "invoice",
        );
        const setup = await adapter.startMembershipCard(binding);
        const intent = await api.setupIntents.confirm(setup.setupId, {
          payment_method: "pm_card_visa",
        });
        assert.equal(intent.status, "succeeded");
        await adapter.verifyMembershipCard(binding, setup.setupId);
        await adapter.applyMembershipCard(binding, setup.setupId);
        const customer = await api.customers.retrieve(cycle.providerCustomerId);
        assert(
          !customer.deleted &&
            customer.invoice_settings.default_payment_method === card.id,
        );
        console.log("Replaced only the delinquent subscription card");
        await advance(
          Math.max(start + 604800 + 10810, failed.next_payment_attempt + 3600),
        );
        const retry = await api.invoices.retrieve(failed.id);
        console.log("Retry", retry.status, retry.attempt_count);
        assert.equal(retry.status, "paid");
        assert.equal(retry.attempt_count, 2);
        continue;
      }
      const state = await adapter.inspectRenewal(cycle);
      console.log("Collection", state?.status, state?.automatic);
      assert.equal(state?.status, "paid");
      assert.equal(
        (await adapter.readSubscription(cycle.subscriptionId)).status,
        "paid",
      );
    }
  }
} finally {
  Date.now = now;
  let failures = 0;
  for (const release of [
    () => api.testHelpers.testClocks.del(clock.id),
    ...cleanup,
  ]) {
    try {
      await release();
    } catch {
      failures++;
    }
  }
  console.log("Cleanup failures", failures);
  if (failures) {
    console.error("Review test fixtures", label);
    process.exitCode = 1;
  }
}
