import {
  provider,
  integer,
  text,
  callable,
  flag,
  unknown,
} from "../diagnostics/provider";
export default provider(
  "stripe",
  {
    createStripePayment: ["refundBySession", "readSubscription"],
    createStripeWebhookEndpointManager: ["create"],
    verifyStripeWebhookSigningSecret: [],
  },
  (c, check) => {
    if (c.name === "verifyStripeWebhookSigningSecret")
      return check(c.argumentLiteral?.(0), "signing secret", text);
    if (c.method === "refundBySession") {
      check(c.argumentLiteral?.(0), "sessionId", text);
      check(c.argumentLiteral?.(1), "idempotencyKey", text);
      check(c.argumentLiteral?.(2), "amountCents", integer, true);
      return;
    }
    if (c.method === "readSubscription")
      return check(c.argumentLiteral?.(0), "subscription ID", text);
    if (c.method === "create") {
      check(
        c.literal("url"),
        "webhook URL",
        (v) => text(v) && URL.canParse(v) && new URL(v).protocol === "https:",
      );
      check(c.stringList?.("enabledEvents"), "enabledEvents", callable);
      check(c.literal("disabled"), "disabled", flag, true);
      return;
    }
    check(c.literal("secretKey"), "secretKey", text);
    if (c.name !== "createStripePayment") return;
    const one = c.literal("webhookSecret"),
      many = c.stringList?.("webhookSecrets");
    if (!text(one) && many !== true)
      check(
        one === unknown || many === unknown ? unknown : false,
        "webhook signing secret",
        callable,
      );
    for (const key of ["membershipItems", "onWebhookSecretVerified"])
      check(c.callback?.(key), key, callable, true);
  },
);
