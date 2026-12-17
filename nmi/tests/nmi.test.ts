import { test, expect } from "bun:test";
import {
  createNmiPayment,
  fortPointProfile,
  parseQueryTransaction,
  verifyNmiSignature,
} from "../src";
import { createHmac } from "node:crypto";

const report =
  "<nm_response><transaction><transaction_id>42</transaction_id><cc_number>xxxx1234</cc_number><network_token_used>Y</network_token_used><network_token>xxxxxxxx5678</network_token></transaction></nm_response>";
test("separate card and token suffixes only when used", () => {
  const data = parseQueryTransaction(report);
  expect(data.cardLastFour).toBe("1234");
  expect(data.networkTokenLastFour).toBe("5678");
  expect(JSON.stringify(data)).not.toContain("xxxx");
  expect(
    parseQueryTransaction(report.replace(">Y<", ">N<")).networkTokenLastFour,
  ).toBeUndefined();
  expect(
    parseQueryTransaction(report.replace("5678", "56xx")).networkTokenLastFour,
  ).toBeUndefined();
});
test("custom gateway can be query-only and rejects mismatched results", async () => {
  const calls: string[] = [];
  const client = createNmiPayment({
    profile: { gatewayBase: "https://gateway.example/", features: ["query"] },
    queryKey: "query",
    apiKey: "api",
    fetchImpl: async (url, init) => {
      calls.push(String(url));
      expect(init?.redirect).toBe("error");
      expect(String(init?.body)).toContain("security_key=query");
      return new Response(report);
    },
  });
  expect((await client.queryTransaction("42")).data?.networkTokenLastFour).toBe(
    "5678",
  );
  expect((await client.queryTransaction("43")).error?.status).toBe(502);
  expect((await client.voidTransaction("42")).error?.status).toBe(501);
  expect(calls).toEqual(Array(2).fill("https://gateway.example/api/query.php"));
  expect(() =>
    createNmiPayment({
      profile: { gatewayBase: "http://gateway.example", features: [] },
    }),
  ).toThrow();
});
test("no automatic replay of uncertain sales or writes during prerender", async () => {
  let calls = 0;
  let blocked = false;
  const client = createNmiPayment({
    profile: fortPointProfile,
    apiKey: "test",
    mutationsDisabled: () => blocked,
    fetchImpl: async (url, init) => {
      calls++;
      expect(String(url)).toBe(
        "https://secure.fppgateway.com/api/v5/payments/sale",
      );
      expect(new Headers(init?.headers).get("Authorization")).toBe("test");
      throw new Error("connection lost");
    },
  });
  const input = {
    amountCents: 100,
    customerVaultId: "customer",
    externalId: "order",
    initialTransactionId: "42",
  };
  expect((await client.chargeSavedCard(input)).error?.status).toBe(0);
  blocked = true;
  expect((await client.chargeSavedCard(input)).error?.status).toBe(503);
  expect(calls).toBe(1);
});
test("invoice transport sends idempotency and auth only to configured host", async () => {
  const client = createNmiPayment({
    profile: fortPointProfile,
    apiKey: "test",
    fetchImpl: async (url, init) => {
      expect(String(url)).toBe(
        "https://secure.fppgateway.com/api/v5/invoices/42/send",
      );
      const h = new Headers(init?.headers);
      expect(h.get("Authorization")).toBe("test");
      expect(h.get("Idempotency-Key")).toBe("intent");
      return new Response(null, { status: 204 });
    },
  });
  expect(
    (
      await client.invoiceRequest("/invoices/42/send", {
        method: "POST",
        idempotencyKey: "intent",
      })
    ).status,
  ).toBe(204);
  expect(() => client.invoiceRequest("/invoices/../payments")).toThrow();
});
test("webhook signature covers exact body", () => {
  const sig =
    "t=123,s=" + createHmac("sha256", "test").update("123.{}").digest("hex");
  expect(verifyNmiSignature("{}", sig, "test").valid).toBe(true);
  expect(verifyNmiSignature("{} ", sig, "test").valid).toBe(false);
});

test("invalid money, transaction IDs and empty report filters never reach the gateway", async () => {
  let requests = 0;
  const client = createNmiPayment({
    profile: fortPointProfile,
    apiKey: "test",
    queryKey: "test",
    fetchImpl: async () => {
      requests++;
      throw new Error("unexpected call");
    },
  });
  expect(
    (await client.refundTransaction({ transactionId: "42", amountCents: 1.5 }))
      .error?.status,
  ).toBe(400);
  expect((await client.voidTransaction("..")).error?.status).toBe(400);
  expect((await client.queryTransaction("")).error?.status).toBe(400);
  expect(requests).toBe(0);
});
