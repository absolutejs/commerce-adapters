// Static checks only. Never evaluate caller expressions or report option values.
const targets = [
  {
    name: "createSquareOAuth",
    from: "@absolutejs/commerce-square",
    fields: {
      applicationId: "string",
      applicationSecret: "string",
      environment: ["production", "sandbox"],
      baseUrl: "string",
      apiVersion: "string",
    },
  },
  {
    name: "createSquareTerminal",
    from: "@absolutejs/commerce-square",
    fields: {
      environment: ["production", "sandbox"],
      webhookSignatureKey: "string",
      webhookUrl: "string",
      apiVersion: "string",
      baseUrl: "string",
    },
  },
];
function inspectCommerceSquare(review, { absent, unknown }) {
  const { call, errors, pending } = review;
  const target = targets.find(
    (entry) => entry.name === call.name && entry.from === call.from,
  );
  for (const [key, kind] of Object.entries(target.fields)) {
    const field = call.argumentField?.(0, key);
    if (!field || field.literal === absent) {
      continue;
    }
    const { literal: value, callback } = field;
    if (value === unknown && callback === unknown) {
      pending.add(key);
      continue;
    }
    const valid = Array.isArray(kind)
      ? kind.includes(value)
      : kind === "function"
        ? callback === true
        : typeof value === kind;
    if (!valid) {
      errors.add(
        "Set " +
          key +
          " to " +
          (Array.isArray(kind) ? "one of " + kind.join(", ") : "a " + kind),
      );
      continue;
    }
    if (
      ["applicationId", "applicationSecret", "webhookSignatureKey"].includes(
        key,
      ) &&
      !(value.trim().length > 0)
    )
      errors.add("Use nonblank text for " + key);
  }
}
export default {
  contract: 1,
  check(context) {
    if (!context.reviewSource)
      return [
        {
          id: "source",
          label: "commerce-square diagnostics",
          status: "skip",
          detail: "Use Doctor 0.147.0 or later for package source checks.",
        },
      ];
    return context.reviewSource(targets, inspectCommerceSquare);
  },
};
