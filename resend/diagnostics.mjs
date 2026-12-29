// Never send mail, load a client or print message fields.
const from = "@absolutejs/commerce-resend";
const targets = [
  { from, name: "createResendEmailProvider", methods: ["send"] },
  { from, name: "createStrictResendSender" },
];
const text = (v) => typeof v === "string" && v.trim().length > 0;
function inspectCommerceResend(r, { absent, unknown }) {
  const { call, get, errors, pending, prod, warnings } = r;
  function address(v, key) {
    if (v === unknown) {
      pending.add(key);
      return;
    }
    if (!text(v) || /[\r\n]/.test(v)) {
      errors.add("Supply a single-line address for " + key);
      return;
    }
    // Leave full mailbox syntax and verified-domain checks to the provider.
    if (!v.includes("@")) warnings.add("Verify the mailbox for " + key);
  }
  if (call.method === "send") {
    address(get("to"), "to");
    r.text("subject");
    r.text("html");
    if (get("idempotencyKey") !== absent)
      warnings.add(
        "Best-effort send ignores idempotencyKey. Use createStrictResendSender for durable retries",
      );
    if (get("replyTo") !== absent)
      warnings.add(
        "Set replyTo on the provider. Message overrides are ignored",
      );
    return;
  }
  r.text("apiKey");
  if (r.structured("apiKey")) errors.add("Supply text for apiKey");
  address(get("from"), "from");
  if (r.structured("from")) errors.add("Supply one sender for from");
  if (
    get("client") !== absent &&
    r.object("client") &&
    r.object("client.emails")
  )
    r.callback("client.emails.send");
  if (prod && text(get("apiKey")) && get("client") === absent)
    warnings.add("Load apiKey from server configuration");
  if (call.name === "createResendEmailProvider") {
    r.callback("onError", true);
    if (prod && get("onError") === absent)
      warnings.add("Route best-effort failures to a safe onError handler");
  } else if (get("onError") !== absent)
    warnings.add(
      "Strict delivery rejects on failure. Handle the rejection instead of onError",
    );
  if (get("replyTo") !== absent) {
    const list = call.members("replyTo", "list");
    if (list) {
      if (!list.length) errors.add("Provide at least one replyTo address");
      for (const item of list) address(item.literal("$self"), "replyTo");
    } else if (r.structured("replyTo"))
      errors.add("Use an address or array for replyTo");
    else address(get("replyTo"), "replyTo");
  }
}
export default {
  contract: 1,
  check(context) {
    if (!context.reviewSource)
      return [
        {
          id: "source",
          label: "commerce-resend diagnostics",
          status: "skip",
          detail: "Use Doctor 0.147.0 or later for package source checks.",
        },
      ];
    return context.reviewSource(targets, inspectCommerceResend);
  },
};
