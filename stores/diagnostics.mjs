// Package-owned offline checks. Only static call metadata is inspected.
const targets = [
  { from: "@absolutejs/commerce-stores", name: "calculateStoreEarningsCents" },
];
function inspect(input, { absent, unknown }) {
  function stores(r) {
    for (const k of [
      "saleCents",
      "productionCents",
      "paymentFeeCents",
      "quantity",
    ])
      if (r.required(k)) r.limit(k, k === "quantity" ? 1 : 0);
    r.limit("refundCents", 0);
    if (!r.object("policy")) return;
    choice(r, "policy.mode", [
      "fixed_per_item",
      "percentage_of_sale",
      "percentage_of_net_margin",
    ]);
    const mode = r.get("policy.mode");
    if (mode === "fixed_per_item") {
      r.text("policy.currency");
      validate(
        r,
        r.get("policy.amountCents"),
        "nonnegative policy cents",
        numberIn(0),
      );
    } else if (mode !== unknown)
      validate(
        r,
        r.get("policy.basisPoints"),
        "basis points between 0 and 10000",
        numberIn(0, 10000),
      );
  }
  function choice(r, key, values) {
    validate(
      r,
      r.get(key),
      key + " (" + values.join(", ") + ")",
      (v) => typeof v === "string" && values.includes(v),
    );
  }
  function validate(r, v, label, valid) {
    if (v === unknown) r.pending.add(label);
    else if (!valid(v)) r.errors.add("Provide " + label);
  }
  function numberIn(min, max = Number.MAX_SAFE_INTEGER, integer = true) {
    return (v) =>
      typeof v === "number" &&
      Number.isFinite(v) &&
      (!integer || Number.isSafeInteger(v)) &&
      v >= min &&
      v <= max;
  }
  stores(input);
}
export default {
  contract: 1,
  check(context) {
    if (!context.reviewSource)
      return [
        {
          id: "source",
          label: "commerce-stores diagnostics",
          status: "skip",
          detail: "Use Doctor 0.147.0 or later for package source checks.",
        },
      ];
    return context.reviewSource(targets, inspect);
  },
};
