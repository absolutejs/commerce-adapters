// Inspect literals only. Never read a token, contact Square or initiate checkout.
const from = "@absolutejs/commerce-square";
const targets = [
  {
    from,
    name: "createSquareOAuth",
    methods: ["authorizeUrl", "exchangeCode", "refresh", "revoke", "locations"],
  },
  { from, name: "refreshingAccessToken" },
  {
    from,
    name: "createSquareTerminal",
    methods: [
      "cancelCheckout",
      "getCheckout",
      "listDevices",
      "startCheckout",
      "verifyWebhook",
    ],
  },
  {
    from,
    name: "createSquarePayments",
    methods: [
      "createCheckout",
      "createCoupon",
      "refundBySession",
      "retrieveCheckout",
      "retrieveRefund",
      "verifyWebhook",
      "payCheckout",
      "priceCheckout",
      "retrieveFees",
    ],
  },
];
const text = (v) => typeof v === "string" && v.trim().length > 0;
const positive = (v) => Number.isSafeInteger(v) && v > 0;
function inspectCommerceSquare(r, { absent, unknown }) {
  const { get, call, prod, errors, warnings, pending } = r;
  const arg = (i, k) => call.argumentLiteral(i, k);
  function check(v, key, valid, optional = false) {
    if (v === unknown) pending.add(key);
    else if (!(optional && v === absent) && !valid(v))
      errors.add("Check " + key);
  }
  function list(key) {
    const items = call.members(key, "list");
    if (!items && get(key) === unknown && !r.structured(key)) pending.add(key);
    else if (!items?.length) errors.add("Supply a nonempty " + key + " list");
    return items ?? [];
  }
  if (call.method) {
    switch (call.method) {
      case "listDevices":
        if (arg(0) !== absent) errors.add("List devices without arguments");
        break;
      case "startCheckout":
        r.text("deviceId");
        r.text("idempotencyKey");
        check(
          get("amountCents"),
          "amountCents as positive whole cents",
          positive,
        );
        r.optionalText("currency");
        for (const [k, max] of [
          ["note", 500],
          ["reference", 40],
        ]) {
          check(get(k), k, (v) => typeof v === "string", true);
          if (typeof get(k) === "string" && get(k).length > max)
            warnings.add("Square truncates " + k);
        }
        break;
      case "verifyWebhook": {
        check(arg(0), "raw webhook body", text);
        check(arg(1), "webhook signature", text);
        check(
          call.receiverLiteral("webhookSignatureKey"),
          "webhookSignatureKey",
          text,
        );
        const override =
          call.name === "createSquareTerminal" && arg(2) !== absent;
        check(
          override ? arg(2) : call.receiverLiteral("webhookUrl"),
          "webhookUrl",
          text,
        );
        break;
      }
      case "authorizeUrl":
        r.text("state");
        r.endpoint("redirectUri");
        r.optionalText("locale");
        check(get("session"), "session", (v) => typeof v === "boolean", true);
        for (const scope of list("scopes"))
          check(scope.literal("$self"), "scope", text);
        if (prod && text(get("state")))
          warnings.add("Generate a fresh state per authorization");
        break;
      case "exchangeCode":
        r.text("code");
        r.endpoint("redirectUri");
        break;
      case "revoke":
        if (get("merchantId") === absent && get("accessToken") === absent)
          errors.add("Supply a merchantId or accessToken");
        r.optionalText("merchantId");
        r.optionalText("accessToken");
        break;
      case "createCheckout":
        if (get("mode") === "subscription")
          errors.add("Square checkout does not support subscriptions");
        if (get("uiMode") === "embedded")
          errors.add("Choose hosted or elements checkout");
        if (get("uiMode") !== "elements") r.endpoint("successUrl");
        for (const line of list("lineItems")) {
          check(line.literal("name"), "line name", text);
          check(line.literal("quantity"), "line quantity", positive);
          check(
            line.literal("amountCents"),
            "line amountCents",
            (v) => Number.isSafeInteger(v) && v >= 0,
          );
        }
        if (
          get("automaticTax") === true &&
          call.receiverLiteral("taxRule") === absent
        )
          warnings.add("Provide taxRule for automaticTax");
        break;
      case "createCoupon":
        if (
          (get("percentOff") === absent) ===
            (get("amountOffCents") === absent) &&
          get("percentOff") !== unknown &&
          get("amountOffCents") !== unknown
        )
          errors.add("Choose one discount amount or percentage");
        check(
          get("percentOff"),
          "percentOff",
          (v) => Number.isFinite(v) && v > 0 && v <= 100,
          true,
        );
        check(get("amountOffCents"), "amountOffCents", positive, true);
        break;
      case "payCheckout":
        check(arg(0), "checkout ID", text);
        check(arg(1, "sourceId"), "sourceId", text);
        check(arg(1, "email"), "buyer email", text);
        break;
      case "refundBySession":
        check(arg(0), "checkout ID", text);
        check(arg(1), "idempotency key", text);
        check(arg(2), "refund cents", positive, true);
        break;
      default:
        check(arg(0), call.method + " identifier or token", text);
    }
    return;
  }
  if (call.name === "refreshingAccessToken") {
    r.text("refreshToken");
    r.limit("renewAfterMs");
    r.callback("now", true);
    const oauth = call.factory("oauth");
    if (oauth?.from !== from || oauth.name !== "createSquareOAuth")
      r.methods("oauth", "refresh");
    return;
  }
  check(
    get("environment"),
    "environment",
    (v) => v === "sandbox" || v === "production",
    true,
  );
  r.callback("fetchImpl", true);
  r.endpoint("baseUrl");
  r.optionalText("apiVersion");
  if (prod && get("environment") === "sandbox")
    warnings.add("Confirm sandbox routing for production");
  if (prod && text(get("baseUrl")))
    warnings.add("Review baseUrl because it overrides the Square environment");
  if (call.name === "createSquareOAuth") {
    r.text("applicationId");
    r.text("applicationSecret");
    if (prod && text(get("applicationSecret")))
      warnings.add("Load applicationSecret from server configuration");
    return;
  }
  if (call.callback("accessToken") !== true) r.text("accessToken");
  if (prod && text(get("accessToken")))
    warnings.add("Load accessToken from server configuration");
  r.optionalText("webhookSignatureKey");
  r.endpoint("webhookUrl");
  if (get("webhookUrl") !== absent && get("webhookSignatureKey") === absent)
    errors.add("Set webhookSignatureKey with webhookUrl");
  if (call.name === "createSquarePayments") {
    r.text("locationId");
    r.methods("store", "create", "read", "readByOrder", "update");
    r.callback("taxRule", true);
    if (get("webhookSignatureKey") !== absent && get("webhookUrl") === absent)
      errors.add("Provide webhookUrl for payment verification");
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
