// The one place that talks to Square: auth, version pin, and its errors kept
// whole so a caller can tell a declined card from an outage.

import type { SquareConfig } from "./index";

export const SQUARE_HOSTS = {
  production: "https://connect.squareup.com",
  sandbox: "https://connect.squareupsandbox.com",
};
export const DEFAULT_API_VERSION = "2025-01-23";
export const DEFAULT_CURRENCY = "USD";
const REQUEST_TIMEOUT_MS = 30_000;

type SquareErrorBody = { category?: string; code?: string; detail?: string };

export class SquareRequestError extends Error {
  readonly category: string | null;
  readonly code: string | null;
  readonly status: number;
  constructor(status: number, error: SquareErrorBody | undefined) {
    super(error?.detail ?? `Square request failed (${status})`);
    this.category = error?.category ?? null;
    this.code = error?.code ?? null;
    this.name = "SquareRequestError";
    this.status = status;
  }
}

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
    });
    const payload = (await response.json().catch(() => ({}))) as {
      errors?: SquareErrorBody[];
    } & T;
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
  if (!key || !endpoint)
    throw new Error("Square webhook signature key and URL are required");
  const expected = await hmacBase64(key, `${endpoint}${payload}`);
  if (!timingSafeEqual(expected, signature))
    throw new Error("Square webhook signature did not match");
};
