import type { CommerceFailureKind } from "@absolutejs/commerce";
import { CUSTOMCAT_API_BASE_URL } from "./constants";

export type CustomCatHttpConfig = {
  apiKey: string;
  /** Bound catalog and inventory lookups; default 30 seconds. */
  timeoutMs?: number;
  baseUrl?: string;
  fetch?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
};

export type JsonRecord = Record<string, unknown>;

export const record = (value: unknown): value is JsonRecord =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const stringValue = (value: unknown) =>
  typeof value === "string" || typeof value === "number" ? String(value) : "";

/** A failed CustomCat call: its status, and what it means for
 *  `@absolutejs/commerce/health`. */
export class CustomCatRequestError extends Error {
  readonly commerceFailure: CommerceFailureKind;
  readonly status: number | undefined;
  constructor(
    message: string,
    failure: CommerceFailureKind,
    status?: number,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "CustomCatRequestError";
    this.commerceFailure = failure;
    this.status = status;
  }
}

const CREDENTIAL_WORDS =
  /api[ _-]?key|unauthori[sz]ed|forbidden|not authenticated|invalid (?:key|token|credentials)/iu;

const failureFor = (status: number, words: string): CommerceFailureKind => {
  if (status === 401 || status === 403 || CREDENTIAL_WORDS.test(words))
    return "credentials";
  if (status === 402) return "allowance";
  if (status === 429) return "busy";
  if (status === 408 || status === 504) return "timeout";
  if (status >= 500) return "down";
  return "rejected";
};

export const createCustomCatRequest = (config: CustomCatHttpConfig) => {
  if (!config.apiKey.trim()) throw new Error("CustomCat API key is required");
  const fetcher = config.fetch ?? globalThis.fetch;
  const baseUrl = (config.baseUrl ?? CUSTOMCAT_API_BASE_URL).replace(/\/$/, "");

  return async (
    path: string,
    init?: RequestInit,
    includeKeyInQuery = false,
  ): Promise<unknown> => {
    const url = new URL(`${baseUrl}${path}`);
    if (includeKeyInQuery) url.searchParams.set("api_key", config.apiKey);
    const response = await fetcher(url, {
      ...init,
      redirect: "error",
      signal: init?.signal ?? AbortSignal.timeout(config.timeoutMs ?? 30000),
    }).catch((error: unknown) => {
      throw new CustomCatRequestError(
        `CustomCat could not be reached: ${error instanceof Error ? error.message : String(error)}`,
        error instanceof Error && error.name === "TimeoutError"
          ? "timeout"
          : "down",
        undefined,
        { cause: error },
      );
    });
    const text = await response.text().catch(() => "");
    let payload: unknown = {};
    let unreadable = false;
    try {
      payload = text ? JSON.parse(text) : {};
    } catch {
      unreadable = true;
    }
    const said = record(payload)
      ? stringValue(
          payload.error_description ?? payload.error ?? payload.message,
        )
      : "";
    if (!response.ok || said) {
      const message =
        said ||
        response.headers.get("x-fail-message") ||
        (unreadable ? text.slice(0, 200) : "") ||
        `CustomCat request failed (${response.status})`;
      throw new CustomCatRequestError(
        `CustomCat refused the request (${response.status}): ${message}`,
        failureFor(response.ok ? 400 : response.status, message),
        response.status,
      );
    }
    // A 200 that isn't JSON is a proxy or error page, never an answer.
    if (unreadable)
      throw new CustomCatRequestError(
        `CustomCat answered with something that isn't JSON: ${text.slice(0, 200)}`,
        "invalid",
        response.status,
      );

    return payload;
  };
};
