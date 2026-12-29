import { provider, text, positive } from "../diagnostics/provider";
export default provider(
  "easypost",
  {
    createEasyPostProvider: [
      "buyLabel",
      "inspectLabel",
      "rates",
      "buyCheapestLabel",
      "track",
    ],
  },
  (c, check) => {
    if (!c.method) return check(c.literal("apiKey"), "apiKey", text);
    if (c.method === "track")
      return check(c.argumentLiteral?.(0), "trackingNumber", text);
    if (c.method === "buyLabel" || c.method === "inspectLabel") {
      for (const key of ["shipmentId", "rateId"])
        check(c.literal(key), key, text);
      return;
    }
    for (const key of ["weightOz", "lengthIn", "widthIn", "heightIn"])
      check(c.literal("parcel." + key), "parcel." + key, positive);
  },
);
