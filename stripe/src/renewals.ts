import type Stripe from "stripe";
import {
  type Resolver,
  type Amount,
  resolveItems,
  renewal,
  requirePlan,
  stripeRef,
  sameAmount,
} from "./planInvoice";

type Identity = {
  guardId: string;
  subscriptionId: string;
  providerCustomerId: string;
};
type Enrollment = Identity & { priceId: string; currency: string };
type Cycle = Enrollment & {
  start: number;
  itemKey?: string;
  scheduleId?: string;
};
type Snapshot = Amount & { invoiceId: string; start: number; end: number };
export function heldBy(sub: Stripe.Subscription) {
  const pause = sub.pause_collection;
  return pause?.behavior === "keep_as_draft" && !pause.resumes_at
    ? sub.metadata?.commerce_guard
    : undefined;
}
function bound(sub: Stripe.Subscription, r: Identity) {
  requirePlan(
    sub.id === r.subscriptionId &&
      stripeRef(sub.customer) === r.providerCustomerId &&
      sub.collection_method === "charge_automatically" &&
      !!r.guardId,
  );
}
async function checkOutstanding(stripe: Stripe, subscription: string) {
  requirePlan(!(await hasOutstanding(stripe, subscription)));
}
async function hasOutstanding(stripe: Stripe, subscription: string) {
  for (const status of ["draft", "open"] as const) {
    const outstanding = await stripe.invoices.list({
      subscription,
      status,
      limit: 1,
    });
    if (outstanding.data.length) return true;
  }
  return false;
}
export function renewalControls(stripe: Stripe, resolve: Resolver) {
  async function get(r: Identity) {
    requirePlan(/^sub_[a-zA-Z0-9]+$/.test(r.subscriptionId));
    const sub = await stripe.subscriptions.retrieve(r.subscriptionId, {
      expand: ["latest_invoice"],
    });
    bound(sub, r);
    return sub;
  }
  async function armRenewals(r: Enrollment) {
    const sub = await get(r);
    const { item, itemKey } = resolveItems(sub, resolve);
    const invoice = sub.latest_invoice;
    requirePlan(
      (sub.status === "active" || sub.status === "trialing") &&
        !sub.pending_update &&
        !sub.cancel_at &&
        !sub.cancel_at_period_end &&
        item.price.id === r.priceId &&
        item.price.currency === r.currency &&
        (!invoice ||
          (typeof invoice !== "string" && invoice.status === "paid")) &&
        (!sub.metadata?.commerce_guard ||
          sub.metadata.commerce_guard === r.guardId),
    );
    const from = item.current_period_end * 1000;
    requirePlan(from > Date.now());
    await checkOutstanding(stripe, sub.id);
    if (!heldBy(sub)) {
      requirePlan(!sub.pause_collection && !sub.metadata?.commerce_guard);
      const updated = await stripe.subscriptions.update(
        sub.id,
        {
          pause_collection: { behavior: "keep_as_draft" },
          metadata: { commerce_guard: r.guardId },
        },
        { idempotencyKey: "commerce-arm-" + r.guardId },
      );
      bound(updated, r);
      requirePlan(heldBy(updated) === r.guardId);
    }
    const current = await get(r);
    const after = resolveItems(current, resolve);
    requirePlan(
      heldBy(current) === r.guardId &&
        after.itemKey === itemKey &&
        after.item.price.id === r.priceId &&
        after.item.current_period_end * 1000 === from &&
        stripeRef(current.latest_invoice) === stripeRef(invoice),
    );
    return { from, itemKey, guardId: r.guardId };
  }
  async function restoreRenewals(r: Identity) {
    const sub = await get(r);
    requirePlan(sub.metadata?.commerce_guard === r.guardId);
    if (!sub.pause_collection) {
      await stripe.subscriptions.update(sub.id, {
        pause_collection: { behavior: "keep_as_draft" },
      });
    }
    requirePlan(heldBy(await get(r)) === r.guardId);
  }
  async function inspectRenewal(r: Cycle) {
    const sub = await get(r);
    const { item, itemKey } = resolveItems(sub, resolve);
    requirePlan(
      heldBy(sub) === r.guardId &&
        itemKey === r.itemKey &&
        ["active", "past_due", "trialing"].includes(sub.status) &&
        !sub.pending_update &&
        !sub.cancel_at_period_end &&
        (!sub.cancel_at || sub.cancel_at * 1000 > Date.now()),
    );
    if (item.current_period_start * 1000 < r.start) return null;
    requirePlan(
      item.current_period_start * 1000 === r.start &&
        r.start <= Date.now() &&
        item.current_period_end * 1000 > Date.now() &&
        item.price.id === r.priceId &&
        (!r.scheduleId || stripeRef(sub.schedule) === r.scheduleId),
    );
    const inv = sub.latest_invoice;
    requirePlan(
      inv &&
        typeof inv !== "string" &&
        inv.id &&
        (inv.billing_reason === "subscription_cycle" ||
          (!!r.scheduleId && inv.billing_reason === "subscription_update")) &&
        inv.collection_method === "charge_automatically" &&
        stripeRef(inv.parent?.subscription_details?.subscription) === sub.id &&
        stripeRef(inv.customer) === r.providerCustomerId &&
        inv.currency === r.currency &&
        typeof inv.auto_advance === "boolean" &&
        typeof inv.attempted === "boolean" &&
        (inv.auto_advance || inv.status === "paid" || !inv.attempted) &&
        !inv.amount_paid_off_stripe,
    );
    const quote = renewal(inv, sub, item, itemKey);
    requirePlan(
      inv.status === "open" || inv.status === "draft" || inv.status === "paid",
    );
    requirePlan(
      inv.status === "paid"
        ? inv.amount_paid === inv.total && inv.amount_remaining === 0
        : inv.amount_paid === 0 && inv.amount_remaining === inv.total,
    );
    return {
      ...quote,
      invoiceId: inv.id,
      start: r.start,
      end: item.current_period_end * 1000,
      status: inv.status,
      failed: sub.status === "past_due",
      automatic: inv.auto_advance,
      ...(inv.status === "open" && !inv.attempted && inv.auto_advance
        ? { paymentPending: true }
        : {}),
    };
  }
  async function advanceRenewal(
    r: Cycle,
    s: Snapshot,
    step: "finalize" | "release",
  ) {
    const fresh = await inspectRenewal(r);
    requirePlan(
      fresh &&
        fresh.invoiceId === s.invoiceId &&
        fresh.start === s.start &&
        fresh.end === s.end &&
        sameAmount(fresh, s) &&
        (fresh.automatic === false || fresh.paymentPending === true),
    );
    const options = {
      idempotencyKey: "commerce-" + step + "-" + r.guardId + "-" + s.invoiceId,
    };
    if (step === "finalize") {
      requirePlan(fresh.status === "draft");
      await stripe.invoices.finalizeInvoice(
        s.invoiceId,
        { auto_advance: false },
        options,
      );
    } else {
      requirePlan(step === "release" && fresh.status === "open");
      if (!fresh.automatic)
        await stripe.invoices.update(
          s.invoiceId,
          { auto_advance: true },
          options,
        );
      // A paused subscription can leave an unattempted open invoice even
      // after enabling advancement. Verify again before its first attempt.
      const armed = await inspectRenewal(r);
      requirePlan(
        armed &&
          armed.invoiceId === s.invoiceId &&
          armed.start === s.start &&
          armed.end === s.end &&
          sameAmount(armed, s),
      );
      if (!armed.paymentPending) return;
      try {
        await stripe.invoices.pay(
          s.invoiceId,
          { off_session: true },
          { idempotencyKey: "commerce-pay-" + r.guardId + "-" + s.invoiceId },
        );
      } catch (error) {
        // Accept a decline only after a fresh read proves Stripe owns retries.
        const after = await inspectRenewal(r);
        if (
          !after ||
          after.invoiceId !== s.invoiceId ||
          !sameAmount(after, s) ||
          !(
            after.status === "paid" ||
            (after.status === "open" &&
              after.automatic &&
              !after.paymentPending &&
              after.failed)
          )
        )
          throw error;
      }
    }
  }
  return { armRenewals, restoreRenewals, inspectRenewal, advanceRenewal };
}
export async function withUpgradeWindow<T>(
  stripe: Stripe,
  sub: Stripe.Subscription,
  r: Identity & { end: number; changeId: string; windowUntil?: number },
  run: () => Promise<T>,
  restore: (r: Identity) => Promise<void>,
) {
  const ready = () =>
    r.windowUntil &&
    Date.now() < r.windowUntil &&
    r.windowUntil <= Date.now() + 300000 &&
    r.end - Date.now() >= 86400000;
  bound(sub, r);
  requirePlan(ready() && heldBy(sub) === r.guardId && !sub.schedule);
  await checkOutstanding(stripe, sub.id);
  requirePlan(ready());
  try {
    const opened = await stripe.subscriptions.update(
      sub.id,
      { pause_collection: "" },
      { idempotencyKey: "commerce-window-" + r.changeId },
    );
    bound(opened, r);
    requirePlan(
      !opened.pause_collection &&
        opened.metadata?.commerce_guard === r.guardId &&
        opened.status === "active" &&
        !opened.pending_update &&
        !opened.schedule &&
        stripeRef(opened.latest_invoice) === stripeRef(sub.latest_invoice) &&
        opened.items.data.length === sub.items.data.length &&
        opened.items.data.every(
          (i) =>
            i.current_period_end * 1000 === r.end &&
            sub.items.data.some(
              (previous) =>
                previous.id === i.id &&
                previous.price.id === i.price.id &&
                previous.quantity === i.quantity,
            ),
        ) &&
        ready(),
    );
    return await run();
  } finally {
    await restore(r);
  }
}

type Member = Enrollment & {
  itemKey?: string;
  end: number;
  actionId: string;
  scheduleId?: string;
  nextPriceId?: string;
};
type CancelMode = "period_end" | "resume" | "now";

async function customerSubscription(
  stripe: Stripe,
  resolve: Resolver,
  r: Member,
  allowCancelled = false,
) {
  requirePlan(
    /^sub_[a-zA-Z0-9]+$/.test(r.subscriptionId) &&
      /^[a-f0-9-]{36}$/.test(r.actionId),
  );
  const sub = await stripe.subscriptions.retrieve(r.subscriptionId);
  bound(sub, r);
  const { item, itemKey } = resolveItems(sub, resolve);
  requirePlan(
    itemKey === r.itemKey &&
      (item.price.id === r.priceId ||
        (r.scheduleId &&
          stripeRef(sub.schedule) === r.scheduleId &&
          item.current_period_start * 1000 === r.end &&
          item.price.id === r.nextPriceId)) &&
      item.price.currency === r.currency &&
      sub.metadata?.commerce_guard === r.guardId,
  );
  if (allowCancelled && sub.status === "canceled") return sub;
  requirePlan(
    heldBy(sub) === r.guardId &&
      !sub.pending_update &&
      ["active", "trialing", "past_due"].includes(sub.status),
  );
  return sub;
}

export function membershipControls(stripe: Stripe, resolve: Resolver) {
  async function startMembershipCard(r: Member) {
    const sub = await customerSubscription(stripe, resolve, r);
    const intent = await stripe.setupIntents.create(
      {
        customer: r.providerCustomerId,
        usage: "off_session",
        payment_method_types: ["card"],
        metadata: {
          commerce_action: r.actionId,
          commerce_guard: r.guardId,
          commerce_subscription: sub.id,
        },
      },
      { idempotencyKey: "commerce-card-" + r.actionId },
    );
    requirePlan(
      intent.client_secret &&
        stripeRef(intent.customer) === r.providerCustomerId,
    );
    return { setupId: intent.id, clientSecret: intent.client_secret };
  }
  async function card(r: Member, setupId: string) {
    requirePlan(/^seti_[a-zA-Z0-9]+$/.test(setupId));
    const intent = await stripe.setupIntents.retrieve(setupId, {
      expand: ["payment_method"],
    });
    const pm = intent.payment_method;
    requirePlan(
      intent.id === setupId &&
        intent.status === "succeeded" &&
        intent.usage === "off_session" &&
        stripeRef(intent.customer) === r.providerCustomerId &&
        intent.metadata?.commerce_action === r.actionId &&
        intent.metadata.commerce_guard === r.guardId &&
        intent.metadata.commerce_subscription === r.subscriptionId &&
        pm &&
        typeof pm !== "string" &&
        pm.type === "card" &&
        stripeRef(pm.customer) === r.providerCustomerId,
    );
    return pm.id;
  }
  async function verifyMembershipCard(r: Member, setupId: string) {
    await customerSubscription(stripe, resolve, r);
    await card(r, setupId);
  }
  async function applyMembershipCard(r: Member, setupId: string) {
    const id = await card(r, setupId);
    const sub = await customerSubscription(stripe, resolve, r);
    if (stripeRef(sub.default_payment_method) !== id)
      await stripe.subscriptions.update(
        sub.id,
        { default_payment_method: id, proration_behavior: "none" },
        { idempotencyKey: "commerce-apply-" + r.actionId },
      );
    requirePlan(
      stripeRef(
        (await customerSubscription(stripe, resolve, r)).default_payment_method,
      ) === id,
    );
  }
  async function inspectMembershipCancellation(r: Member) {
    const sub = await customerSubscription(stripe, resolve, r);
    if (sub.schedule) return "plan_change" as const;
    if (sub.status === "past_due" || (await hasOutstanding(stripe, sub.id)))
      return "invoice" as const;
    const { item } = resolveItems(sub, resolve);
    if (
      item.current_period_end * 1000 !== r.end ||
      Date.now() >= r.end ||
      (sub.cancel_at &&
        (!sub.cancel_at_period_end || sub.cancel_at * 1000 !== r.end))
    )
      return "review" as const;
    return null;
  }
  async function changeMembershipCancellation(r: Member, mode: CancelMode) {
    requirePlan(["now", "period_end", "resume"].includes(mode));
    const sub = await customerSubscription(stripe, resolve, r, mode === "now");
    if (sub.status === "canceled") return;
    requirePlan(!sub.schedule);
    const { item } = resolveItems(sub, resolve);
    requirePlan(
      item.current_period_end * 1000 === r.end &&
        Date.now() < r.end &&
        sub.status !== "past_due" &&
        (!sub.cancel_at ||
          (sub.cancel_at_period_end && sub.cancel_at * 1000 === r.end)),
    );
    await checkOutstanding(stripe, sub.id);
    if (mode === "now") {
      const result = await stripe.subscriptions.cancel(sub.id, {
        invoice_now: false,
        prorate: false,
      });
      requirePlan(result.id === sub.id && result.status === "canceled");
    } else if (sub.cancel_at_period_end !== (mode === "period_end")) {
      await stripe.subscriptions.update(
        sub.id,
        {
          cancel_at_period_end: mode === "period_end",
          proration_behavior: "none",
        },
        { idempotencyKey: "commerce-cancel-" + r.actionId },
      );
    }
  }
  return {
    inspectMembershipCancellation,
    startMembershipCard,
    verifyMembershipCard,
    applyMembershipCard,
    changeMembershipCancellation,
  };
}
