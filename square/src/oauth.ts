// Square OAuth (code flow) for a platform that serves a seller's shop.
//
// Square tells partner developers not to ask a seller for a personal access
// token: it never expires and carries every permission the owner has. The
// sanctioned route is OAuth — the seller presses Connect, signs in at Square,
// approves the scopes, and the platform receives a code it swaps for tokens.
//
// In the code flow the refresh token does not expire and refreshing returns
// the same one, so a host can keep it as an ordinary secret (an env var) and
// mint 30-day access tokens from it in memory. `refreshingAccessToken` does
// that, and its result plugs straight into `createSquareTerminal`'s
// `accessToken`.

import {
  readSquareJson,
  SquareRequestError,
  squareUnreachable,
} from "./request";

export type SquareOAuthConfig = {
  /** The application ID from the Square Developer Dashboard (sq0idp-…). */
  applicationId: string;
  /** The application secret from the OAuth page of that dashboard. */
  applicationSecret: string;
  environment?: "production" | "sandbox";
  /** Overrides `environment`; see `SquareConfig.baseUrl`. */
  baseUrl?: string;
  apiVersion?: string;
  fetchImpl?: typeof fetch;
};

export type SquareTokens = {
  accessToken: string;
  /** When the access token stops working. */
  expiresAt: Date | null;
  merchantId: string | null;
  /** Code flow: valid until the seller disconnects the app. */
  refreshToken: string | null;
};

export type SquareLocation = {
  id: string;
  name: string;
  status: "active" | "inactive";
  /** One line, as a person would write it. */
  address: string | null;
  currency: string | null;
};

/** The scopes a shop's counter and website need, by what they are for. */
export const SQUARE_SCOPES = {
  /** Take a card on a paired Square Terminal. */
  terminal: [
    "PAYMENTS_WRITE",
    "PAYMENTS_READ",
    "DEVICE_CREDENTIAL_MANAGEMENT",
    "DEVICES_READ",
  ],
  /** Take a card on the website (Web Payments SDK + CreatePayment). */
  online: ["PAYMENTS_WRITE", "PAYMENTS_READ", "ORDERS_WRITE", "ORDERS_READ"],
  /** Read the business name and locations, to show who connected. */
  merchant: ["MERCHANT_PROFILE_READ"],
} as const;

export type SquareScope =
  (typeof SQUARE_SCOPES)[keyof typeof SQUARE_SCOPES][number];

const HOSTS = {
  production: "https://connect.squareup.com",
  sandbox: "https://connect.squareupsandbox.com",
};
const DEFAULT_API_VERSION = "2025-01-23";
const REQUEST_TIMEOUT_MS = 30_000;

type RawTokens = {
  access_token?: string;
  expires_at?: string;
  merchant_id?: string;
  refresh_token?: string;
};
type RawLocation = {
  id?: string;
  name?: string;
  status?: string;
  currency?: string;
  address?: {
    address_line_1?: string;
    locality?: string;
    administrative_district_level_1?: string;
    postal_code?: string;
  };
};

const toTokens = (raw: RawTokens): SquareTokens => {
  if (!raw.access_token)
    throw new SquareRequestError(
      200,
      { detail: "Square returned no access token" },
      "invalid",
    );

  return {
    accessToken: raw.access_token,
    expiresAt: raw.expires_at ? new Date(raw.expires_at) : null,
    merchantId: raw.merchant_id ?? null,
    refreshToken: raw.refresh_token ?? null,
  };
};

const addressLine = (raw: RawLocation["address"]) => {
  if (!raw) return null;
  const cityState = [raw.locality, raw.administrative_district_level_1]
    .filter(Boolean)
    .join(", ");
  const line = [
    raw.address_line_1,
    [cityState, raw.postal_code].filter(Boolean).join(" "),
  ]
    .filter(Boolean)
    .join(", ");

  return line || null;
};

/** Unique, unguessable `state` for one authorize round trip. */
export const newOAuthState = () => {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);

  return Buffer.from(bytes).toString("base64url");
};

export const createSquareOAuth = (config: SquareOAuthConfig) => {
  const host = (
    config.baseUrl ?? HOSTS[config.environment ?? "production"]
  ).replace(/\/$/u, "");
  const call = config.fetchImpl ?? fetch;
  const apiVersion = config.apiVersion ?? DEFAULT_API_VERSION;

  const post = async <T>(path: string, body: unknown, auth?: string) => {
    const response = await call(`${host}${path}`, {
      body: JSON.stringify(body),
      headers: {
        ...(auth ? { Authorization: auth } : {}),
        "Content-Type": "application/json",
        "Square-Version": apiVersion,
      },
      method: "POST",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    }).catch((error: unknown) => {
      throw squareUnreachable(error);
    });
    const payload = await readSquareJson<T & { message?: string }>(response);
    if (!response.ok) {
      const first = payload.errors?.[0];
      throw new SquareRequestError(response.status, {
        ...first,
        detail:
          first?.detail ??
          payload.message ??
          `Square request failed (${response.status})`,
      });
    }

    return payload;
  };

  return {
    /**
     * Where to send the seller. `state` must be checked on the way back;
     * `session: false` (the default) shows Square's sign-in even when the
     * seller is already signed in, which Square recommends in production so
     * nobody approves on the wrong account.
     */
    authorizeUrl(input: {
      scopes: readonly string[];
      state: string;
      redirectUri?: string;
      session?: boolean;
      locale?: string;
    }) {
      const params = new URLSearchParams({
        client_id: config.applicationId,
        scope: [...new Set(input.scopes)].join(" "),
        session: String(input.session ?? false),
        state: input.state,
      });
      if (input.redirectUri) params.set("redirect_uri", input.redirectUri);
      if (input.locale) params.set("locale", input.locale);

      return `${host}/oauth2/authorize?${params.toString()}`;
    },

    /** Swap the code from the redirect for tokens. Codes are single-use and
     *  expire after five minutes. */
    async exchangeCode(input: { code: string; redirectUri?: string }) {
      const raw = await post<RawTokens>("/oauth2/token", {
        client_id: config.applicationId,
        client_secret: config.applicationSecret,
        code: input.code,
        grant_type: "authorization_code",
        ...(input.redirectUri ? { redirect_uri: input.redirectUri } : {}),
      });

      return toTokens(raw);
    },

    /** A fresh access token from a refresh token. */
    async refresh(refreshToken: string) {
      const raw = await post<RawTokens>("/oauth2/token", {
        client_id: config.applicationId,
        client_secret: config.applicationSecret,
        grant_type: "refresh_token",
        refresh_token: refreshToken,
      });
      const tokens = toTokens(raw);

      return { ...tokens, refreshToken: tokens.refreshToken ?? refreshToken };
    },

    /** Disconnect: every token this app holds for the seller stops working. */
    async revoke(input: { accessToken?: string; merchantId?: string }) {
      await post<{ success?: boolean }>(
        "/oauth2/revoke",
        {
          client_id: config.applicationId,
          ...(input.accessToken ? { access_token: input.accessToken } : {}),
          ...(input.merchantId ? { merchant_id: input.merchantId } : {}),
        },
        `Client ${config.applicationSecret}`,
      );
    },

    /** The seller's locations, to say who connected and to pick the one
     *  online payments land in. Needs MERCHANT_PROFILE_READ. */
    async locations(accessToken: string): Promise<SquareLocation[]> {
      const response = await call(`${host}/v2/locations`, {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Square-Version": apiVersion,
        },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      }).catch((error: unknown) => {
        throw squareUnreachable(error);
      });
      const payload = await readSquareJson<{ locations?: RawLocation[] }>(
        response,
      );
      if (!response.ok)
        throw new SquareRequestError(response.status, payload.errors?.[0]);
      if (payload.locations !== undefined && !Array.isArray(payload.locations))
        throw new SquareRequestError(
          response.status,
          { detail: "Square's locations answer had no list of locations" },
          "invalid",
        );

      return (payload.locations ?? []).map((raw) => ({
        address: addressLine(raw.address),
        currency: raw.currency ?? null,
        id: raw.id ?? "",
        name: raw.name ?? "",
        status: raw.status === "ACTIVE" ? "active" : "inactive",
      }));
    },
  };
};

export type SquareOAuth = ReturnType<typeof createSquareOAuth>;

/**
 * An access-token getter backed by a refresh token. Mints on first use,
 * keeps the token in memory, and mints again once it is `renewAfterMs` old
 * (Square asks for renewal every 7 days or less) or within a day of expiry.
 * Concurrent callers share one refresh.
 */
export const refreshingAccessToken = (input: {
  oauth: Pick<SquareOAuth, "refresh">;
  refreshToken: string;
  renewAfterMs?: number;
  now?: () => number;
}) => {
  const renewAfter = input.renewAfterMs ?? 6 * 24 * 60 * 60 * 1000;
  const now = input.now ?? Date.now;
  const DAY = 24 * 60 * 60 * 1000;
  let current: { token: string; mintedAt: number; expiresAt: number } | null =
    null;
  let inFlight: Promise<string> | null = null;

  const stale = () =>
    !current ||
    now() - current.mintedAt >= renewAfter ||
    now() >= current.expiresAt - DAY;

  return async (): Promise<string> => {
    if (!stale() && current) return current.token;
    if (inFlight) return inFlight;
    inFlight = input.oauth
      .refresh(input.refreshToken)
      .then((tokens) => {
        const mintedAt = now();
        current = {
          expiresAt: tokens.expiresAt?.getTime() ?? mintedAt + 30 * DAY,
          mintedAt,
          token: tokens.accessToken,
        };

        return tokens.accessToken;
      })
      .finally(() => {
        inFlight = null;
      });

    return inFlight;
  };
};
