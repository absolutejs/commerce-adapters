// NMI's Result values keep the statuses recovery relies on, and each error now
// says what it means; an unreadable settlement is thrown so commerce records it.
import { expect, test } from "bun:test";
import { createNmiPayment, NmiRequestError } from "../src";

const client = (answer: () => Response | Promise<Response>) =>
  createNmiPayment({
    apiKey: "api",
    fetchImpl: async () => answer(),
    profile: {
      features: ["query", "sale", "vault", "refund", "void"],
      gatewayBase: "https://gateway.example/",
    },
    queryKey: "query",
  });

test("a refused key inside a 200 keeps its 502 and reads as credentials", async () => {
  const result = await client(
    () => new Response("<nm_response><error>Authentication Failed</error></nm_response>"),
  ).queryTransaction("42");
  expect(result.error?.status).toBe(502);
  expect(result.error?.commerceFailure).toBe("credentials");
});

test("NMI unreachable or slow reads so", async () => {
  const down = await client(() => {
    throw new TypeError("fetch failed");
  }).queryTransaction("42");
  expect(down.error?.commerceFailure).toBe("down");
  const slow = await client(() => {
    throw new DOMException("The operation timed out.", "TimeoutError");
  }).queryTransaction("42");
  expect(slow.error?.commerceFailure).toBe("timeout");
});

test("a payment answer that isn't JSON is invalid; statuses keep their meaning", async () => {
  const unreadable = await client(() => new Response("<html/>")).voidTransaction(
    "123",
  );
  expect(unreadable.error?.commerceFailure).toBe("invalid");
  for (const [status, kind] of [
    [401, "credentials"],
    [429, "busy"],
    [503, "down"],
    [400, "rejected"],
  ] as const) {
    const result = await client(() =>
      Response.json({ message: "no" }, { status }),
    ).voidTransaction("123");
    expect([status, result.error?.commerceFailure]).toEqual([status, kind]);
  }
});

test("a settlement that can't be read is thrown with why", async () => {
  const error = await client(() => new Response("", { status: 503 }))
    .readSettlement("42")
    .catch((thrown: unknown) => thrown);
  expect(error).toBeInstanceOf(NmiRequestError);
  expect((error as NmiRequestError).commerceFailure).toBe("down");
});
