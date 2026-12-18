import { test, expect } from "bun:test";
import { createCustomCatFulfillment } from "../src";
test("require the echoed merchant ID and distinguish partial shipment", async () => {
  let body: unknown = {};
  const provider = createCustomCatFulfillment({
    apiKey: "fixture",
    fetch: async (url, init) => {
      expect(new URL(url.toString()).pathname).toEndWith(
        "/order/status/order-1",
      );
      expect(init?.method ?? "GET").toBe("GET");
      return Response.json(body);
    },
  });
  for (const invalid of [
    {},
    { ORDER_ID: "other", status: "Shipped" },
    { CUSTOMCAT_ORDER_ID: "order-1", status: "Shipped" },
    { ORDER_ID: "order-1" },
  ]) {
    body = invalid;
    await expect(provider.getOrderByExternalId("order-1")).rejects.toThrow();
  }
  for (const [status, expected] of [
    ["Partially Shipped", "partially_shipped"],
    ["Not Shipped", "pending"],
    ["Shipped", "shipped"],
  ]) {
    body = { ORDER_ID: "order-1", CUSTOMCAT_ORDER_ID: "cc-1", status };
    expect((await provider.getOrderByExternalId("order-1")).status).toBe(
      expected,
    );
  }
});
