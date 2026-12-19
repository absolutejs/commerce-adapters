import type Stripe from "stripe";
import { createHash } from "node:crypto";
export type ItemMap = {
  membershipItemId: string;
  addOns: readonly {
    name: string;
    itemId: string;
    priceId: string;
    quantity: number;
  }[];
};
export type Resolver =
  ((subscriptionId: string) => ItemMap | undefined) | undefined;
export type Amount = {
  amount: number;
  currency: string;
  membershipAmount?: number;
  tax?: number;
  exclusiveTax?: number;
  discount?: number;
  itemKey?: string;
};
export function requirePlan(ok: unknown): asserts ok {
  if (!ok)
    throw Error("Review subscription plan, timing or price before changing it");
}
export function stripeRef(value: string | { id: string } | null | undefined) {
  return typeof value === "string" ? value : value?.id;
}
export function sameAmount(a: Amount, b: Amount) {
  return (
    a.amount === b.amount &&
    a.currency === b.currency &&
    a.membershipAmount === b.membershipAmount &&
    a.tax === b.tax &&
    a.exclusiveTax === b.exclusiveTax &&
    a.discount === b.discount &&
    a.itemKey === b.itemKey
  );
}
export function resolveItems(sub: Stripe.Subscription, resolve: Resolver) {
  const items = sub.items.data,
    map = resolve?.(sub.id);
  requirePlan(
    !sub.items.has_more &&
      items.length > 0 &&
      (map ? map.addOns.length + 1 === items.length : items.length === 1),
  );
  const item = map
    ? items.find((i) => i.id === map.membershipItemId)
    : items[0];
  requirePlan(
    item &&
      item.quantity === 1 &&
      item.price.recurring &&
      new Set(items.map((i) => i.id)).size === items.length &&
      new Set(items.map((i) => i.price.id)).size === items.length,
  );
  if (!map) return { item, itemKey: undefined };
  requirePlan(
    item.price.billing_scheme === "per_unit" &&
      item.price.recurring.usage_type === "licensed" &&
      !item.price.transform_quantity &&
      Number.isSafeInteger(item.price.unit_amount) &&
      !item.billing_thresholds,
  );
  const seen = new Set([item.id]),
    names = new Set<string>();
  const bindings = map.addOns.map((a) => {
    const i = items.find((i) => i.id === a.itemId);
    requirePlan(
      i &&
        a.name.trim() &&
        a.name.trim() === a.name &&
        !names.has(a.name) &&
        !seen.has(i.id) &&
        i.price.id === a.priceId &&
        Number.isSafeInteger(a.quantity) &&
        a.quantity > 0 &&
        i.quantity === a.quantity &&
        i.price.billing_scheme === "per_unit" &&
        i.price.recurring?.usage_type === "licensed" &&
        !i.price.transform_quantity &&
        !i.billing_thresholds &&
        Number.isSafeInteger(i.price.unit_amount) &&
        i.price.currency === item.price.currency &&
        i.price.recurring.interval === item.price.recurring!.interval &&
        i.price.recurring.interval_count ===
          item.price.recurring!.interval_count &&
        i.current_period_start === item.current_period_start &&
        i.current_period_end === item.current_period_end,
    );
    seen.add(i.id);
    names.add(a.name);
    return JSON.stringify([a.name, i.id, i.price.id, i.quantity]);
  });
  return {
    item,
    itemKey: createHash("sha256")
      .update(JSON.stringify([item.id, bindings.sort()]))
      .digest("hex"),
  };
}
type Tax = { amount: number; tax_behavior: string };
function taxes(rows: Tax[] | null | undefined) {
  let tax = 0,
    exclusive = 0;
  for (const t of rows ?? []) {
    requirePlan(
      Number.isSafeInteger(t.amount) &&
        (t.tax_behavior === "exclusive" || t.tax_behavior === "inclusive"),
    );
    tax += t.amount;
    if (t.tax_behavior === "exclusive") exclusive += t.amount;
  }
  return { tax, exclusive };
}
function breakdown(
  invoice: Stripe.Invoice,
  memberId: string,
  itemKey?: string,
  proration = false,
): Amount {
  requirePlan(
    !invoice.lines.has_more &&
      (!invoice.automatic_tax?.enabled ||
        invoice.automatic_tax.status === "complete") &&
      Number.isSafeInteger(invoice.total) &&
      invoice.total >= 0 &&
      invoice.amount_due === invoice.total &&
      !invoice.starting_balance &&
      !invoice.ending_balance &&
      !invoice.pre_payment_credit_notes_amount &&
      !invoice.post_payment_credit_notes_amount,
  );
  let total = 0,
    member = 0,
    discount = 0,
    lineTax = 0,
    exclusiveTax = 0,
    memberDiscount = 0;
  for (const l of invoice.lines.data) {
    requirePlan(
      Number.isSafeInteger(l.amount) &&
        l.currency === invoice.currency &&
        !l.pretax_credit_amounts?.some((c) => c.type !== "discount"),
    );
    const { tax, exclusive } = taxes(l.taxes);
    lineTax += tax;
    exclusiveTax += exclusive;
    let off = 0;
    for (const d of l.discount_amounts ?? []) {
      requirePlan(Number.isSafeInteger(d.amount) && d.amount >= 0);
      off += d.amount;
    }
    // Stripe already incorporates subscription discounts into proration amounts.
    requirePlan(proration ? off === 0 : l.amount > 0 && off <= l.amount);
    const net = l.amount - off + exclusive;
    total += net;
    discount += off;
    if (l.parent?.subscription_item_details?.subscription_item === memberId) {
      member += net;
      memberDiscount += off;
    }
  }
  const sums = taxes(invoice.total_taxes);
  requirePlan(
    total === invoice.total &&
      Number.isSafeInteger(member) &&
      member >= 0 &&
      member <= total &&
      lineTax === sums.tax &&
      exclusiveTax === sums.exclusive &&
      (!invoice.total_discount_amounts ||
        invoice.total_discount_amounts.reduce((n, d) => n + d.amount, 0) ===
          discount),
  );
  if (!proration && member === 0) requirePlan(memberDiscount > 0);
  return {
    amount: total,
    currency: invoice.currency,
    ...(itemKey ? { itemKey } : {}),
    ...(discount || sums.tax || exclusiveTax || itemKey || member === 0
      ? { membershipAmount: member, discount, tax: sums.tax, exclusiveTax }
      : {}),
  };
}
export function renewal(
  invoice: Stripe.Invoice,
  sub: Stripe.Subscription,
  item: Stripe.SubscriptionItem,
  itemKey?: string,
  target?: string,
) {
  const lines = invoice.lines.data;
  requirePlan(
    (!sub.automatic_tax?.enabled || invoice.automatic_tax?.enabled === true) &&
      lines.length === sub.items.data.length &&
      invoice.currency === item.price.currency,
  );
  let end: number | undefined;
  for (const i of sub.items.data) {
    const line = lines.find(
      (l) => l.parent?.subscription_item_details?.subscription_item === i.id,
    );
    const d = line?.parent?.subscription_item_details;
    requirePlan(
      line &&
        d &&
        d.subscription === sub.id &&
        d.proration === false &&
        line.quantity === i.quantity &&
        stripeRef(line.pricing?.price_details?.price) ===
          (target && i.id === item.id ? target : i.price.id) &&
        line.period.start ===
          (target ? i.current_period_end : i.current_period_start) &&
        line.period.end > line.period.start &&
        (!end || end === line.period.end) &&
        (target || line.period.end === i.current_period_end),
    );
    end = line.period.end;
  }
  return breakdown(invoice, item.id, itemKey);
}
export function prorationLines(
  invoice: Stripe.Invoice,
  subId: string,
  item: Stripe.SubscriptionItem,
  newPrice: string,
  itemKey?: string,
) {
  const lines = invoice.lines.data;
  const debit = lines.find(
    (l) => stripeRef(l.pricing?.price_details?.price) === newPrice,
  );
  const credit = lines.find((l) => l !== debit);
  requirePlan(
    lines.length === 2 &&
      debit &&
      credit &&
      invoice.currency === item.price.currency &&
      debit.amount >= 0 &&
      credit.amount <= 0,
  );
  for (const l of lines) {
    const d = l.parent?.subscription_item_details;
    requirePlan(
      d?.proration === true &&
        d.subscription === subId &&
        d.subscription_item === item.id &&
        l.quantity === 1 &&
        l.currency === invoice.currency &&
        l.period.start === debit.period.start &&
        l.period.end === item.current_period_end,
    );
  }
  const oldPriceId = stripeRef(credit.pricing?.price_details?.price);
  requirePlan(
    oldPriceId &&
      oldPriceId !== newPrice &&
      debit.period.start >= item.current_period_start &&
      debit.period.start < item.current_period_end,
  );
  const amount = breakdown(invoice, item.id, itemKey, true);
  if (amount.amount === 0)
    requirePlan(
      invoice.discounts?.some((d) => {
        if (
          typeof d === "string" ||
          d.deleted ||
          (d.subscription_item && d.subscription_item !== item.id) ||
          (d.subscription && d.subscription !== subId) ||
          (d.end && d.end <= debit.period.start) ||
          d.start > debit.period.start
        )
          return false;
        const coupon = d.source.coupon;
        return (
          coupon &&
          typeof coupon !== "string" &&
          coupon.percent_off === 100 &&
          (!coupon.applies_to?.products.length ||
            coupon.applies_to.products.includes(
              stripeRef(debit.pricing?.price_details?.product) ?? "",
            ))
        );
      }) ||
        debit.pretax_credit_amounts?.some(
          (c) => c.type === "discount" && c.amount > 0,
        ),
    );
  return { ...amount, oldPriceId, effectiveAt: debit.period.start * 1000 };
}
