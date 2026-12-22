// CustomCat failures keep their status and meaning, an unreadable answer is
// never a result, and an unsigned webhook can't move an order.
import { expect, test } from "bun:test";
import {
  createCustomCatCatalog,
  createCustomCatFulfillment,
  CustomCatRequestError,
} from "./index";

type Answer = (url: URL, init?: RequestInit) => Response | Promise<Response>;
const fetching =
  (answer: Answer) => async (input: RequestInfo | URL, init?: RequestInit) =>
    answer(new URL(String(input)), init);

const failureOf = async (run: () => Promise<unknown>) => {
  const error = await run().then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(CustomCatRequestError);
  return error as CustomCatRequestError;
};

const fulfillment = (answer: Answer) =>
  createCustomCatFulfillment({ apiKey: "key", fetch: fetching(answer) });

test("a refused key keeps its status and reads as credentials", async () => {
  const failure = await failureOf(() =>
    fulfillment(() =>
      Response.json({ error: "Invalid API key" }, { status: 401 }),
    ).getOrder("CC-1"),
  );
  expect(failure.status).toBe(401);
  expect(failure.commerceFailure).toBe("credentials");
});

test("an error in a 200 body is still a failure, read by its words", async () => {
  const failure = await failureOf(() =>
    fulfillment(() => Response.json({ error: "Invalid API key" })).getOrder(
      "CC-1",
    ),
  );
  expect(failure.commerceFailure).toBe("credentials");
});

test("a 200 that isn't JSON is invalid; cancelling never makes up an order", async () => {
  const provider = fulfillment(() => new Response("<html>down</html>"));
  expect(
    (await failureOf(() => provider.getOrder("CC-1"))).commerceFailure,
  ).toBe("invalid");
  expect(
    (await failureOf(() => provider.cancelOrder?.("CC-1") ?? Promise.resolve()))
      .commerceFailure,
  ).toBe("invalid");
});

test("a cancel answer without a status is checked with CustomCat", async () => {
  const provider = fulfillment((url, init) =>
    init?.method === "DELETE"
      ? Response.json({ result: "ok" })
      : Response.json({
          CUSTOMCAT_ORDER_ID: "CC-1",
          ORDER_ID: "SHOP-1",
          ORDER_STATUS: "Cancelled",
        }),
  );
  expect((await provider.cancelOrder?.("CC-1"))?.status).toBe("cancelled");
});

test("CustomCat down, unreachable or slow reads so", async () => {
  expect(
    (
      await failureOf(() =>
        fulfillment(() => new Response("", { status: 503 })).getOrder("CC-1"),
      )
    ).commerceFailure,
  ).toBe("down");
  expect(
    (
      await failureOf(() =>
        fulfillment(() => {
          throw new TypeError("fetch failed");
        }).getOrder("CC-1"),
      )
    ).commerceFailure,
  ).toBe("down");
  expect(
    (
      await failureOf(() =>
        fulfillment(() => {
          throw new DOMException("timed out", "TimeoutError");
        }).getOrder("CC-1"),
      )
    ).commerceFailure,
  ).toBe("timeout");
});

test("a webhook is a prompt: the order's state comes from CustomCat", async () => {
  const asked: string[] = [];
  const provider = fulfillment((url) => {
    asked.push(url.pathname);
    return Response.json({
      CUSTOMCAT_ORDER_ID: "CC-1",
      ORDER_ID: "SHOP-1",
      ORDER_STATUS: "In Production",
    });
  });
  const event = await provider.parseWebhook?.(
    new Request("https://shop.example/hook", {
      body: JSON.stringify({
        CUSTOMCAT_ORDER_ID: "CC-1",
        ORDER_STATUS: "Shipped",
      }),
      method: "POST",
    }),
  );
  // The body claimed "Shipped"; CustomCat says it is still in production.
  expect(event?.status).toBe("in_production");
  expect(asked).toEqual(["/api/v1/order/status/CC-1"]);
});

test("a webhook naming no order is refused", async () => {
  const provider = fulfillment(() => Response.json({}));
  expect(
    (
      await failureOf(
        () =>
          provider.parseWebhook?.(
            new Request("https://shop.example/hook", {
              body: "{}",
              method: "POST",
            }),
          ) ?? Promise.resolve(),
      )
    ).commerceFailure,
  ).toBe("rejected");
});

test("a failed taxonomy load is retried, not kept", async () => {
  let calls = 0;
  const catalog = createCustomCatCatalog({
    apiKey: "key",
    fetch: fetching(() => {
      calls += 1;
      return calls === 1
        ? new Response("", { status: 503 })
        : Response.json({ categories: [{ category: "Shirts" }] });
    }),
  });
  await expect(catalog.listTaxonomy()).rejects.toThrow();
  expect((await catalog.listTaxonomy()).map((taxon) => taxon.name)).toEqual([
    "Shirts",
  ]);
});
