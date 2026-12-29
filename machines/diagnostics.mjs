// Package-owned offline checks. Only static call metadata is inspected.
const targets = [
  {
    from: "@absolutejs/commerce-machines",
    name: "createBridgeHandlers",
    methods: ["poll", "report", "telemetry"],
  },
  { from: "@absolutejs/commerce-machines", name: "createBridgeSync" },
  {
    from: "@absolutejs/commerce-machines",
    name: "createMemoryBridgeStore",
    methods: ["claim", "complete", "enqueue"],
  },
];
function inspect(input, { absent, unknown }) {
  function machines(r, c) {
    if (c.name === "createMemoryBridgeStore") {
      if (c.method === "claim" || c.method === "complete") {
        check(
          r,
          c.method === "claim" ? "bridge ID" : "job ID",
          c.argumentLiteral(0),
          text,
        );
        if (c.method === "claim")
          check(r, "claim limit", c.argumentLiteral(1), integer());
        else result(r, c, 1, "");
        return;
      }
      if (c.method === "enqueue") {
        if (!r.object("$self")) return;
        r.text("bridgeId");
        r.text("reference");
        field(r, "action.kind", choice("folder", "raw-tcp", "ipp", "os-print"));
        switch (r.get("action.kind")) {
          case "folder":
            r.text("action.path");
            break;
          case "raw-tcp":
            r.text("action.host");
            field(r, "action.port", integer(1, 65535), true);
            break;
          case "ipp":
            r.text("action.url");
            break;
          case "os-print":
            r.text("action.printer");
            break;
        }
        for (const file of list(r, c, "files") ?? []) {
          for (const key of ["filename", "mime", "bytesBase64"])
            check(r, "bridge file " + key, file.literal(key), string);
        }
        return;
      }
      if (r.get("$self") === absent || !r.object("$self")) return;
      for (const key of ["onlineWindowMs", "claimTimeoutMs", "maxEvents"])
        r.limit(key);
      r.callback("now", true);
      return;
    }
    if (!c.method) {
      if (r.object("$self")) {
        for (const key of [
          "enqueue",
          "claim",
          "complete",
          "heartbeat",
          "status",
        ])
          r.callback(key);
        for (const key of ["list", "pending", "readings", "record", "records"])
          r.callback(key, true);
      }
      const auth = c.argumentField(1, "authenticate").callback;
      if (auth === unknown) r.pending.add("authenticate");
      else if (auth !== true)
        r.errors.add("Supply authenticate in the second argument");
      const limit =
        c.name === "createBridgeSync" ? "maxEventsPerCall" : "maxJobsPerPoll";
      check(r, limit, c.argumentLiteral(1, limit), integer(), true);
      return;
    }
    if (!r.object("$self")) return;
    r.text("token");
    if (c.method === "report") {
      r.text("jobId");
      result(r, c, 0, "result.");
    } else if (c.method === "telemetry") {
      const events = list(r, c, "events");
      if (c.receiverCallback?.("record") === absent)
        r.errors.add("Provide a record callback for telemetry");
      for (const event of events ?? []) {
        const get = event.literal;
        for (const key of ["machineId", "at", "reading.at"])
          check(r, "event " + key, get(key), text);
        check(
          r,
          "event kind",
          get("kind"),
          choice("start", "progress", "finish", "error"),
        );
        check(
          r,
          "reading state",
          get("reading.state"),
          choice("idle", "running", "paused", "error", "offline", "unknown"),
        );
        check(r, "reference", get("reference"), string, true);
      }
    } else if (r.get("info") !== absent && r.object("info")) {
      for (const k of ["version", "platform", "hostname"]) r.text("info." + k);
      for (const cap of list(r, c, "info.capabilities") ?? [])
        check(
          r,
          "bridge capability",
          cap.literal("$self"),
          choice("folder", "raw-tcp", "ipp", "os-print"),
        );
    }
  }
  function check(r, key, v, valid, optional = false) {
    if (v === unknown) r.pending.add(key);
    else if (!(optional && v === absent) && !valid(v))
      r.errors.add("Invalid " + key);
  }
  const text = (v) => typeof v === "string" && !!v.trim();
  const integer =
    (min = 1, max = Number.MAX_SAFE_INTEGER) =>
    (v) =>
      typeof v === "number" && Number.isSafeInteger(v) && v >= min && v <= max;
  function result(r, c, index, prefix) {
    const get = (key) => c.argumentLiteral(index, prefix + key);
    const ok = get("ok");
    check(r, "send result status", ok, bool);
    if (typeof ok === "boolean") {
      const key = ok ? "detail" : "error";
      check(r, "send result " + key, get(key), string);
    }
  }
  const bool = (v) => typeof v === "boolean";
  const string = (v) => typeof v === "string";
  function field(r, key, valid, optional = false) {
    if (r.structured(key)) r.errors.add("Invalid " + key);
    else check(r, key, r.get(key), valid, optional);
  }
  const choice =
    (...names) =>
    (v) =>
      typeof v === "string" && names.includes(v);
  function list(r, c, key) {
    const items = c.members?.(key, "list");
    if (!items) {
      if (
        r.get(key) === unknown &&
        !c.objectLiteral?.(key) &&
        c.callback?.(key) !== true
      )
        r.pending.add(key);
      else r.errors.add("Supply an array for " + key);
    }
    return items;
  }
  machines(input, input.call);
}
export default {
  contract: 1,
  check(context) {
    if (!context.reviewSource)
      return [
        {
          id: "source",
          label: "commerce-machines diagnostics",
          status: "skip",
          detail: "Use Doctor 0.147.0 or later for package source checks.",
        },
      ];
    return context.reviewSource(targets, inspect);
  },
};
