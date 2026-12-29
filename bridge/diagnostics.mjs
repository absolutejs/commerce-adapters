// Package-owned offline checks. Only static call metadata is inspected.
const targets = [
  { from: "@absolutejs/machines-bridge", name: "connectBridge" },
  { from: "@absolutejs/machines-bridge", name: "runBridge" },
  { from: "@absolutejs/machines-bridge", name: "runBridgeHttpPoll" },
];
function inspect(input, { absent, unknown }) {
  function bridge(r) {
    const server = r.get("server");
    if (typeof server === "string") {
      const url = URL.parse(server),
        poll =
          r.api === "runBridgeHttpPoll" || r.get("transport") === "http-poll";
      if (
        !url ||
        url.username ||
        url.password ||
        !(
          poll ? ["http:", "https:"] : ["http:", "https:", "ws:", "wss:"]
        ).includes(url.protocol)
      )
        r.errors.add(
          "Supply a credential-free bridge URL for the selected transport",
        );
      else if (r.prod && ["http:", "ws:"].includes(url.protocol))
        r.warnings.add("Use HTTPS or WSS for the production bridge");
    }
    const path = r.get("socketPath");
    if (path !== absent)
      validate(
        r,
        path,
        "a root-relative WebSocket path",
        (v) => typeof v === "string" && /^\/(?![\/\\])/.test(v),
      );
    r.callback("log", true);
    r.callback("spawn", true);
    flag(r, "discoverPrinters");
    flag(r, "telemetry");
    if (r.api === "connectBridge") {
      r.limit("heartbeatMs");
      r.limit("telemetryBatchMs", 0);
    } else {
      r.callback("fetch", true);
      r.limit("intervalSeconds");
      flag(r, "once");
    }
  }
  function validate(r, v, label, valid) {
    if (v === unknown) r.pending.add(label);
    else if (!valid(v)) r.errors.add("Provide " + label);
  }
  function flag(r, key, optional = true) {
    if (optional && r.get(key) === absent) return;
    validate(r, r.get(key), "a boolean " + key, (v) => typeof v === "boolean");
  }
  bridge(input);
}
export default {
  contract: 1,
  check(context) {
    if (!context.reviewSource)
      return [
        {
          id: "source",
          label: "machines-bridge diagnostics",
          status: "skip",
          detail: "Use Doctor 0.147.0 or later for package source checks.",
        },
      ];
    return context.reviewSource(targets, inspect);
  },
};
