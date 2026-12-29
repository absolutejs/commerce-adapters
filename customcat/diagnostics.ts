import {
  provider,
  callable,
  positive,
  text,
  flag,
} from "../diagnostics/provider";

export default provider(
  "customcat",
  {
    createCustomCatCatalog: [],
    createCustomCatFulfillment: [
      "getOrder",
      "getOrderByExternalId",
      "submitOrder",
    ],
    createCustomCatEffectAdapterDriver: [],
    createCustomCatEffectQueryDriver: [],
  },
  (c, check) => {
    if (c.name.endsWith("Driver"))
      return check(c.argumentCallback?.(0), "providerForKey", callable);
    if (c.method === "submitOrder") {
      check(c.literal("externalOrderId"), "externalOrderId", text);
      const lines = c.members?.("lines", "list");
      check(lines?.length ?? c.literal("lines"), "lines", positive);
      return;
    }
    if (c.method)
      return check(
        c.argumentLiteral?.(0),
        "order ID",
        (v) => text(v) && v !== "." && v !== "..",
      );
    check(c.literal("apiKey"), "apiKey", text);
    check(c.callback?.("fetch"), "fetch", callable, true);
    if (c.name === "createCustomCatCatalog")
      check(c.literal("timeoutMs"), "timeoutMs", positive, true);
    else check(c.literal("sandbox"), "sandbox", flag, true);
  },
);
