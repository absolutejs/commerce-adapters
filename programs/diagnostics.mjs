// Package-owned offline checks. Only static call metadata is inspected.
const targets = [
  { from: "@absolutejs/commerce-programs", name: "allocateFixedKitPrice" },
];
function inspect(input, { absent, unknown }) {
  function programs(r) {
    validate(r, arg(r, 0), "nonnegative total cents", numberIn(0));
    const lines = list(r, 1);
    if (lines?.length === 0) r.errors.add("Supply kit lines");
    const ids = new Set();
    for (const line of lines ?? []) {
      const id = line.literal("id");
      if (typeof id === "string") {
        if (ids.has(id)) r.errors.add("Use unique kit line IDs");
        ids.add(id);
      }
      validate(r, line.literal("id"), "a kit line ID", nonblank);
      validate(r, line.literal("quantity"), "a positive quantity", numberIn(1));
      validate(
        r,
        line.literal("unitPriceCents"),
        "nonnegative unit cents",
        numberIn(0),
      );
    }
  }
  function validate(r, v, label, valid) {
    if (v === unknown) r.pending.add(label);
    else if (!valid(v)) r.errors.add("Provide " + label);
  }
  function arg(r, index, key) {
    return r.call.argumentLiteral
      ? r.call.argumentLiteral(index, key)
      : unknown;
  }
  function numberIn(min, max = Number.MAX_SAFE_INTEGER, integer = true) {
    return (v) =>
      typeof v === "number" &&
      Number.isFinite(v) &&
      (!integer || Number.isSafeInteger(v)) &&
      v >= min &&
      v <= max;
  }
  function list(r, index, key = "$self") {
    const items = r.call.argumentMembers?.(index, key, "list");
    if (!items) {
      const label = key === "$self" ? "argument " + (index + 1) : key;
      if (
        r.call.argumentLiteral?.(index, key === "$self" ? undefined : key) ===
          unknown &&
        !r.call.argumentMembers?.(index, key, "registry") &&
        r.call.argumentCallback?.(index) !== true
      )
        r.pending.add(label);
      else r.errors.add("Supply an array for " + label);
    }
    return items;
  }
  const nonblank = (v) => typeof v === "string" && !!v.trim();
  programs(input);
}
export default {
  contract: 1,
  check(context) {
    if (!context.reviewSource)
      return [
        {
          id: "source",
          label: "commerce-programs diagnostics",
          status: "skip",
          detail: "Use Doctor 0.147.0 or later for package source checks.",
        },
      ];
    return context.reviewSource(targets, inspect);
  },
};
