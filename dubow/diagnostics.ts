import {
  provider,
  callable,
  integer,
  text,
  flag,
} from "../diagnostics/provider";

export default provider(
  "dubow",
  {
    createDubowClient: [],
    createDubowCatalog: [],
    createDubowFulfillment: ["getOrder", "submitOrder"],
  },
  (c, check) => {
    if (c.method === "getOrder")
      return check(
        c.argumentLiteral?.(0),
        "order ID",
        (v) => typeof v === "string" && /^[1-9][0-9]*$/.test(v),
      );
    if (c.method === "submitOrder") {
      const sandbox = c.literal("sandbox");
      check(sandbox, "sandbox", flag, true);
      if (sandbox === true)
        check(
          c.receiverLiteral?.("sandbox"),
          "Dubow sandbox configuration",
          (v) => v === true,
        );
      return;
    }
    check(c.literal("userId"), "userId", integer);
    check(c.literal("password"), "password", text);
    check(c.literal("sandbox"), "sandbox", flag, true);
    check(c.callback?.("fetch"), "fetch", callable, true);
    if (c.name === "createDubowFulfillment") {
      for (const key of ["customerId", "contactId"])
        check(c.argumentLiteral?.(1, key), key, integer);
      check(c.argumentLiteral?.(1, "shipMethod"), "shipMethod", text);
      check(
        c.argumentLiteral?.(1, "procurementType"),
        "procurementType",
        (v) => v === "Custom" || v === "Contract",
        true,
      );
    }
  },
);
