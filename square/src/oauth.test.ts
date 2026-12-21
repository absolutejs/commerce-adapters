import { describe, expect, test } from "bun:test";
import { createSquareTerminal } from "./index";
import {
  createSquareOAuth,
  refreshingAccessToken,
  SQUARE_SCOPES,
} from "./oauth";

type Call = { body: unknown; headers: Record<string, string>; url: string };

const stub = (handler: (call: Call) => Response) => {
  const calls: Call[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const call = {
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
      headers: (init?.headers ?? {}) as Record<string, string>,
      url: String(input),
    };
    calls.push(call);

    return handler(call);
  }) as unknown as typeof fetch;

  return { calls, fetchImpl };
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json" },
    status,
  });

const CONFIG = {
  applicationId: "sq0idp-app",
  applicationSecret: "sq0csp-secret",
};

describe("square oauth", () => {
  test("the authorize link names the app, the scopes and the state", () => {
    const oauth = createSquareOAuth(CONFIG);
    const url = new URL(
      oauth.authorizeUrl({
        redirectUri: "https://shop.test/api/square/oauth/callback",
        scopes: [...SQUARE_SCOPES.terminal, ...SQUARE_SCOPES.online],
        state: "abc",
      }),
    );
    expect(url.origin + url.pathname).toBe(
      "https://connect.squareup.com/oauth2/authorize",
    );
    expect(url.searchParams.get("client_id")).toBe("sq0idp-app");
    expect(url.searchParams.get("state")).toBe("abc");
    expect(url.searchParams.get("session")).toBe("false");
    // duplicates across groups collapse
    expect(url.searchParams.get("scope")?.split(" ")).toEqual([
      "PAYMENTS_WRITE",
      "PAYMENTS_READ",
      "DEVICE_CREDENTIAL_MANAGEMENT",
      "DEVICES_READ",
      "ORDERS_WRITE",
      "ORDERS_READ",
    ]);
  });

  test("sandbox talks to the sandbox host", () => {
    const oauth = createSquareOAuth({ ...CONFIG, environment: "sandbox" });
    expect(oauth.authorizeUrl({ scopes: [], state: "s" })).toStartWith(
      "https://connect.squareupsandbox.com/oauth2/authorize?",
    );
  });

  test("a code becomes tokens", async () => {
    const { calls, fetchImpl } = stub(() =>
      json({
        access_token: "EAAA-access",
        expires_at: "2027-01-12T00:00:00Z",
        merchant_id: "M1",
        refresh_token: "EQAA-refresh",
        token_type: "bearer",
      }),
    );
    const oauth = createSquareOAuth({ ...CONFIG, fetchImpl });
    const tokens = await oauth.exchangeCode({
      code: "code-1",
      redirectUri: "https://shop.test/cb",
    });
    expect(tokens).toEqual({
      accessToken: "EAAA-access",
      expiresAt: new Date("2027-01-12T00:00:00Z"),
      merchantId: "M1",
      refreshToken: "EQAA-refresh",
    });
    expect(calls[0]?.url).toBe("https://connect.squareup.com/oauth2/token");
    expect(calls[0]?.body).toEqual({
      client_id: "sq0idp-app",
      client_secret: "sq0csp-secret",
      code: "code-1",
      grant_type: "authorization_code",
      redirect_uri: "https://shop.test/cb",
    });
  });

  test("a refresh keeps the refresh token when Square omits it", async () => {
    const { calls, fetchImpl } = stub(() =>
      json({ access_token: "EAAA-2", expires_at: "2027-02-01T00:00:00Z" }),
    );
    const oauth = createSquareOAuth({ ...CONFIG, fetchImpl });
    const tokens = await oauth.refresh("EQAA-refresh");
    expect(tokens.accessToken).toBe("EAAA-2");
    expect(tokens.refreshToken).toBe("EQAA-refresh");
    expect(calls[0]?.body).toMatchObject({
      grant_type: "refresh_token",
      refresh_token: "EQAA-refresh",
    });
  });

  test("an error comes back in Square's words", async () => {
    const { fetchImpl } = stub(() =>
      json({ errors: [{ code: "UNAUTHORIZED", detail: "Code expired" }] }, 401),
    );
    const oauth = createSquareOAuth({ ...CONFIG, fetchImpl });
    expect(oauth.exchangeCode({ code: "old" })).rejects.toThrow("Code expired");
  });

  test("revoke authenticates as the client", async () => {
    const { calls, fetchImpl } = stub(() => json({ success: true }));
    const oauth = createSquareOAuth({ ...CONFIG, fetchImpl });
    await oauth.revoke({ merchantId: "M1" });
    expect(calls[0]?.url).toBe("https://connect.squareup.com/oauth2/revoke");
    expect(calls[0]?.headers.Authorization).toBe("Client sq0csp-secret");
    expect(calls[0]?.body).toEqual({
      client_id: "sq0idp-app",
      merchant_id: "M1",
    });
  });

  test("locations read as a person would write them", async () => {
    const { fetchImpl } = stub(() =>
      json({
        locations: [
          {
            address: {
              address_line_1: "449 W Mt Pleasant Ave",
              administrative_district_level_1: "NJ",
              locality: "Livingston",
              postal_code: "07039",
            },
            currency: "USD",
            id: "L1",
            name: "Embroidery Place",
            status: "ACTIVE",
          },
        ],
      }),
    );
    const oauth = createSquareOAuth({ ...CONFIG, fetchImpl });
    expect(await oauth.locations("tok")).toEqual([
      {
        address: "449 W Mt Pleasant Ave, Livingston, NJ 07039",
        currency: "USD",
        id: "L1",
        name: "Embroidery Place",
        status: "active",
      },
    ]);
  });
});

describe("refreshing access token", () => {
  test("mints once, shares it, and renews when it is old", async () => {
    let clock = 0;
    let mints = 0;
    const getToken = refreshingAccessToken({
      now: () => clock,
      oauth: {
        refresh: async (refreshToken) => {
          mints += 1;

          return {
            accessToken: `access-${mints}`,
            expiresAt: new Date(clock + 30 * 86_400_000),
            merchantId: null,
            refreshToken,
          };
        },
      },
      refreshToken: "EQAA",
    });
    const [a, b] = await Promise.all([getToken(), getToken()]);
    expect([a, b, mints]).toEqual(["access-1", "access-1", 1]);
    clock += 86_400_000;
    expect(await getToken()).toBe("access-1");
    clock += 6 * 86_400_000;
    expect(await getToken()).toBe("access-2");
  });

  test("the terminal asks the getter before each request", async () => {
    let n = 0;
    const { calls, fetchImpl } = stub(() => json({ devices: [] }));
    const terminal = createSquareTerminal({
      accessToken: () => `tok-${++n}`,
      fetchImpl,
    });
    await terminal.listDevices();
    await terminal.listDevices();
    expect(calls.map((c) => c.headers.Authorization)).toEqual([
      "Bearer tok-1",
      "Bearer tok-2",
    ]);
  });
});
