// The one place that talks to Square: auth, version pin, and its errors kept
// whole so a caller can tell a declined card from an outage.

import type { CommerceFailureKind } from "@absolutejs/commerce";
import type { SquareConfig } from "./index";

export const SQUARE_HOSTS = {
  production: "https://connect.squareup.com",
  sandbox: "https://connect.squareupsandbox.com",
};
export const DEFAULT_API_VERSION = "2025-01-23";
export const DEFAULT_CURRENCY = "USD";
const REQUEST_TIMEOUT_MS = 30_000;

export type SquareErrorBody = {
  category?: string;
  code?: string;
  detail?: string;
};

const CREDENTIAL_CODES = new Set([
  "ACCESS_TOKEN_EXPIRED",
  "ACCESS_TOKEN_REVOKED",
  "CLIENT_DISABLED",
  "FORBIDDEN",
  "INSUFFICIENT_SCOPES",
  "UNAUTHORIZED",
]);

/** What Square's answer means, as `@absolutejs/commerce/health` reads it.
 *  A card Square refused is the buyer's problem, not Square's. */
export const squareFailureFor = (
  status: number,
  error: SquareErrorBody | undefined,
): CommerceFailureKind | "declined" => {
  if (error?.category === "PAYMENT_METHOD_ERROR") return "declined";
  if (error?.category === "AUTHENTICATION_ERROR") return "credentials";
  if (error?.code && CREDENTIAL_CODES.has(error.code)) return "credentials";
  if (error?.category === "RATE_LIMIT_ERROR" || status === 429) return "busy";
  if (status === 401 || status === 403) return "credentials";
  if (status === 408 || status === 504) return "timeout";
  if (status >= 500 || error?.category === "API_ERROR") return "down";
  return "rejected";
};

export class SquareRequestError extends Error {
  readonly category: string | null;
  readonly code: string | null;
  readonly commerceFailure: CommerceFailureKind | "declined";
  readonly status: number;
  constructor(
    status: number,
    error: SquareErrorBody | undefined,
    failure: CommerceFailureKind | "declined" = squareFailureFor(status, error),
    options?: ErrorOptions,
  ) {
    super(error?.detail ?? `Square request failed (${status})`, options);
    this.category = error?.category ?? null;
    this.code = error?.code ?? null;
    this.commerceFailure = failure;
    this.name = "SquareRequestError";
    this.status = status;
  }
}

/** A request that never got an answer: timed out, or Square unreachable. */
export const squareUnreachable = (error: unknown) =>
  new SquareRequestError(
    0,
    {
      detail: `Square could not be reached: ${error instanceof Error ? error.message : String(error)}`,
    },
    error instanceof Error && error.name === "TimeoutError"
      ? "timeout"
      : "down",
    { cause: error },
  );

/** Read Square's JSON. An answer that isn't JSON is never an empty success. */
export const readSquareJson = async <T>(
  response: Response,
): Promise<T & { errors?: SquareErrorBody[] }> => {
  const text = await response.text().catch(() => "");
  try {
    return JSON.parse(text) as T & { errors?: SquareErrorBody[] };
  } catch (error) {
    if (!response.ok)
      throw new SquareRequestError(response.status, {
        detail: `Square request failed (${response.status}): ${text.slice(0, 200)}`,
      });
    throw new SquareRequestError(
      response.status,
      {
        detail: `Square answered with something that isn't JSON: ${text.slice(0, 200)}`,
      },
      "invalid",
      { cause: error },
    );
  }
};

export const createSquareRequest = (config: SquareConfig) => {
  const host = (
    config.baseUrl ?? SQUARE_HOSTS[config.environment ?? "production"]
  ).replace(/\/$/u, "");
  const call = config.fetchImpl ?? fetch;

  return async <T>(
    path: string,
    init?: { body?: unknown; method?: string },
  ): Promise<T> => {
    const token =
      typeof config.accessToken === "function"
        ? await config.accessToken()
        : config.accessToken;
    const response = await call(`${host}${path}`, {
      body: init?.body === undefined ? undefined : JSON.stringify(init.body),
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "Square-Version": config.apiVersion ?? DEFAULT_API_VERSION,
      },
      method: init?.method ?? "GET",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    }).catch((error: unknown) => {
      throw squareUnreachable(error);
    });
    const payload = await readSquareJson<T>(response);
    if (!response.ok)
      throw new SquareRequestError(response.status, payload.errors?.[0]);

    return payload;
  };
};

/** Square signs the notification URL followed by the raw body. */
const hmacBase64 = async (secret: string, message: string) => {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { hash: "SHA-256", name: "HMAC" },
    false,
    ["sign"],
  );
  const signed = await crypto.subtle.sign("HMAC", key, encoder.encode(message));

  return btoa(String.fromCharCode(...new Uint8Array(signed)));
};

/** Constant-time compare, so a wrong signature cannot be guessed a byte at a
 *  time by watching how long the answer takes. */
const timingSafeEqual = (left: string, right: string) => {
  if (left.length !== right.length) return false;
  let same = 0;
  for (let index = 0; index < left.length; index += 1)
    same |= left.charCodeAt(index) ^ right.charCodeAt(index);

  return same === 0;
};

export const assertSquareSignature = async (
  config: Pick<SquareConfig, "webhookSignatureKey" | "webhookUrl">,
  payload: string,
  signature: string,
  url?: string,
) => {
  const key = config.webhookSignatureKey;
  const endpoint = url ?? config.webhookUrl;
  // Without them no event can ever be verified: a setup problem, not a
  // forged request.
  if (!key || !endpoint)
    throw Object.assign(
      new Error("Square webhook signature key and URL are required"),
      { commerceFailure: "credentials" as const },
    );
  const expected = await hmacBase64(key, `${endpoint}${payload}`);
  if (!timingSafeEqual(expected, signature))
    throw new Error("Square webhook signature did not match");
};
