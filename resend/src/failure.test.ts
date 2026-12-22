import { beforeEach, expect, test } from "bun:test";
import {
  clearCommerceHealthLog,
  createCommerceHealthChecks,
  watchCommerceProvider,
} from "@absolutejs/commerce/health";
import type { Resend } from "resend";
import { createResendEmailProvider } from "./index";
import { createStrictResendSender, ResendSendError } from "./index";

beforeEach(() => clearCommerceHealthLog());

const answering = (answer: () => unknown) =>
  ({ emails: { send: async () => answer() } }) as unknown as Pick<
    Resend,
    "emails"
  >;

const message = {
  html: "<p>Shipped</p>",
  idempotencyKey: "k-1",
  subject: "Shipped",
  to: "buyer@example.com",
};

const strictFailure = async (answer: () => unknown) => {
  const error = await createStrictResendSender({
    apiKey: "k",
    client: answering(answer),
    from: "Shop <s@example.com>",
  })(message).catch((thrown: unknown) => thrown);
  expect(error).toBeInstanceOf(ResendSendError);
  return error as ResendSendError;
};

test("Resend's codes say what a failure means", async () => {
  for (const [name, statusCode, kind] of [
    ["invalid_api_key", 403, "credentials"],
    ["restricted_api_key", 401, "credentials"],
    ["daily_quota_exceeded", 429, "allowance"],
    ["monthly_quota_exceeded", 429, "allowance"],
    ["rate_limit_exceeded", 429, "busy"],
    ["invalid_from_address", 403, "rejected"],
    ["validation_error", 422, "rejected"],
    ["internal_server_error", 500, "down"],
  ] as const) {
    const failure = await strictFailure(() => ({
      data: null,
      error: { message: "no", name, statusCode },
    }));
    expect([name, failure.commerceFailure]).toEqual([name, kind]);
    expect(failure.status).toBe(statusCode);
    expect(failure.code).toBe(name);
  }
});

test("a network failure (Resend's application_error, no status) is down", async () => {
  const failure = await strictFailure(() => ({
    data: null,
    error: {
      message: "Unable to fetch data. The request could not be resolved.",
      name: "application_error",
      statusCode: null,
    },
  }));
  expect(failure.commerceFailure).toBe("down");
});

test("a thrown error and an answer without an id are named too", async () => {
  expect(
    (
      await strictFailure(() => {
        throw new TypeError("fetch failed");
      })
    ).commerceFailure,
  ).toBe("down");
  expect(
    (await strictFailure(() => ({ data: {}, error: null }))).commerceFailure,
  ).toBe("invalid");
});

test("the best-effort provider never throws, but commerce health sees the failure", async () => {
  const reported: unknown[] = [];
  const provider = watchCommerceProvider(
    "email",
    createResendEmailProvider({
      apiKey: "k",
      client: answering(() => ({
        data: null,
        error: { message: "bad key", name: "invalid_api_key", statusCode: 403 },
      })),
      from: "Shop <s@example.com>",
      onError: (error) => reported.push(error),
    }),
  );
  expect(provider.name).toBe("resend");
  for (let attempt = 0; attempt < 3; attempt += 1) await provider.send(message);
  expect(reported).toHaveLength(3);
  expect((reported[0] as ResendSendError).commerceFailure).toBe("credentials");
  const check = createCommerceHealthChecks({ graceMs: 0 }).find(
    (entry) => entry.name === "commerce_email",
  );
  const result = await check?.check();
  expect(result?.status).toBe("warn");
  expect(result?.message).toContain("(resend)");
});

test("a delivered email records a success", async () => {
  const provider = createResendEmailProvider({
    apiKey: "k",
    client: answering(() => ({ data: { id: "e-1" }, error: null })),
    from: "Shop <s@example.com>",
  });
  await provider.send(message);
  const check = createCommerceHealthChecks({ graceMs: 0 }).find(
    (entry) => entry.name === "commerce_email",
  );
  expect((await check?.check())?.status).toBe("pass");
});
