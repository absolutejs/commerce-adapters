// Square's answers say what a failure means, so commerce health can tell a
// refused token from an outage, and a declined card from either.
import { expect, test } from "bun:test";
import { createSquareTerminal, SquareRequestError } from "./index";
import { createSquareOAuth } from "./oauth";

const answering = (answer: () => Response | Promise<Response>) =>
  (async () => answer()) as unknown as typeof fetch;

const terminal = (answer: () => Response | Promise<Response>) =>
  createSquareTerminal({
    accessToken: "token",
    environment: "sandbox",
    fetchImpl: answering(answer),
  });

const failureOf = async (run: () => Promise<unknown>) => {
  const error = await run().then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(SquareRequestError);
  return error as SquareRequestError;
};

const squareError = (status: number, category: string, code: string) =>
  Response.json(
    { errors: [{ category, code, detail: `${code} detail` }] },
    { status },
  );

test("Square's categories and codes say what a failure means", async () => {
  for (const [status, category, code, kind] of [
    [401, "AUTHENTICATION_ERROR", "UNAUTHORIZED", "credentials"],
    [401, "AUTHENTICATION_ERROR", "ACCESS_TOKEN_EXPIRED", "credentials"],
    [403, "INVALID_REQUEST_ERROR", "INSUFFICIENT_SCOPES", "credentials"],
    [429, "RATE_LIMIT_ERROR", "RATE_LIMITED", "busy"],
    [500, "API_ERROR", "INTERNAL_SERVER_ERROR", "down"],
    [503, "API_ERROR", "SERVICE_UNAVAILABLE", "down"],
    [400, "INVALID_REQUEST_ERROR", "INVALID_VALUE", "rejected"],
    [402, "PAYMENT_METHOD_ERROR", "CARD_DECLINED", "declined"],
  ] as const) {
    const failure = await failureOf(() =>
      terminal(() => squareError(status, category, code)).listDevices(),
    );
    expect([code, failure.commerceFailure]).toEqual([code, kind]);
    expect(failure.status).toBe(status);
    expect(failure.code).toBe(code);
  }
});

test("a 2xx that isn't JSON is invalid, never an empty success", async () => {
  const failure = await failureOf(() =>
    terminal(() => new Response("<html>maintenance</html>")).listDevices(),
  );
  expect(failure.commerceFailure).toBe("invalid");
});

test("an error page that isn't JSON keeps its status", async () => {
  const failure = await failureOf(() =>
    terminal(() => new Response("Bad gateway", { status: 502 })).listDevices(),
  );
  expect(failure.status).toBe(502);
  expect(failure.commerceFailure).toBe("down");
});

test("Square unreachable is down; a timeout is timeout", async () => {
  expect(
    (
      await failureOf(() =>
        terminal(() => {
          throw new TypeError("fetch failed");
        }).listDevices(),
      )
    ).commerceFailure,
  ).toBe("down");
  expect(
    (
      await failureOf(() =>
        terminal(() => {
          throw new DOMException("The operation timed out.", "TimeoutError");
        }).listDevices(),
      )
    ).commerceFailure,
  ).toBe("timeout");
});

test("a webhook without its signing key is a setup problem, not a forgery", async () => {
  const error = await createSquareTerminal({ accessToken: "t" })
    .verifyWebhook?.("{}", "sig", "https://shop.example/hook")
    .catch((thrown: unknown) => thrown);
  expect(error).toMatchObject({ commerceFailure: "credentials" });
});

const oauth = (answer: () => Response | Promise<Response>) =>
  createSquareOAuth({
    applicationId: "app",
    applicationSecret: "secret",
    environment: "sandbox",
    fetchImpl: answering(answer),
  });

test("OAuth keeps Square's status: a revoked refresh token is credentials", async () => {
  const failure = await failureOf(() =>
    oauth(() =>
      squareError(401, "AUTHENTICATION_ERROR", "UNAUTHORIZED"),
    ).refresh("old"),
  );
  expect(failure.status).toBe(401);
  expect(failure.commerceFailure).toBe("credentials");
});

test("OAuth: an answer without a token, or that isn't JSON, is invalid", async () => {
  expect(
    (await failureOf(() => oauth(() => Response.json({})).refresh("r")))
      .commerceFailure,
  ).toBe("invalid");
  expect(
    (
      await failureOf(() =>
        oauth(() => new Response("<html/>")).locations("token"),
      )
    ).commerceFailure,
  ).toBe("invalid");
});
