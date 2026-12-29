import { provider, callable, text, unknown } from "../diagnostics/provider";
function gateway(v: unknown) {
  if (typeof v !== "string") return false;
  try {
    const url = new URL(v);
    return (
      url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      url.pathname === "/" &&
      !url.search &&
      !url.hash
    );
  } catch {
    return false;
  }
}
const features = new Set([
  "query",
  "sale",
  "vault",
  "validation",
  "refund",
  "void",
  "threeDS",
  "invoices",
  "classicInvoiceUpdate",
  "products",
]);
export default provider(
  "nmi",
  {
    createNmiPayment: [
      "readSettlement",
      "queryTransaction",
      "queryTransactionByOrderId",
    ],
  },
  (c, check) => {
    if (c.method) {
      check(c.argumentLiteral?.(0), "transaction or report reference", text);
      check(c.receiverLiteral?.("queryKey"), "queryKey", text);
      const enabled = c
        .receiverMembers?.("profile.features")
        ?.map((m) => m.literal("$self"));
      if (enabled)
        check(
          enabled.includes("query")
            ? true
            : enabled.includes(unknown)
              ? unknown
              : false,
          "query feature",
          callable,
        );
      return;
    }
    check(
      c.literal("profile.gatewayBase"),
      "profile.gatewayBase (HTTPS origin)",
      gateway,
    );
    const enabled = c.members?.("profile.features", "list");
    if (!enabled)
      check(c.literal("profile.features"), "profile.features", () => false);
    else
      for (const m of enabled)
        check(
          m.literal("$self"),
          "profile.features",
          (v) => typeof v === "string" && features.has(v),
        );
    check(
      c.literal("queryKey"),
      "queryKey",
      text,
      !enabled?.some((m) => m.literal("$self") === "query"),
    );
    check(c.literal("apiKey"), "apiKey", text, true);
    for (const key of ["mutationsDisabled", "fetchImpl"])
      check(c.callback?.(key), key, callable, true);
  },
);
