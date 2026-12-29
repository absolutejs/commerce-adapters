import { createHash, timingSafeEqual } from "node:crypto";
import type { CheckoutSession } from "@absolutejs/commerce";

export class MiCampError extends Error {
  constructor(
    public code: string,
    public commerceFailure = "invalid",
  ) {
    super("MiCamp " + code);
  }
}
export function check(ok: unknown, code = "invalid_response"): asserts ok {
  if (!ok) throw new MiCampError(code);
}
export function id(x: unknown) {
  check(
    (typeof x === "number" || typeof x === "string") &&
      /^[1-9]\d*$/.test(String(x)) &&
      Number.isSafeInteger(Number(x)),
    "invalid_id",
  );
  return String(x);
}
export function money(n: number) {
  check(
    Number.isSafeInteger(n) && n > 0 && n <= 999999999999,
    "invalid_amount",
  );
  return Math.floor(n / 100) + "." + String(n % 100).padStart(2, "0");
}
export function cents(x: unknown) {
  check(
    (typeof x === "string" || typeof x === "number") &&
      /^\d+(\.\d{1,2})?$/.test(String(x)),
  );
  const [whole, part = ""] = String(x).split(".");
  const n = Number(whole) * 100 + Number(part.padEnd(2, "0"));
  money(n);
  return n;
}
export function digest(x: unknown) {
  return createHash("sha256").update(JSON.stringify(x)).digest("hex");
}
export type Entry = { fingerprint: string; result: string | null };
export interface Journal {
  // Atomic insert-if-absent, returning true only to the winner.
  claim(key: string, fingerprint: string): Promise<boolean>;
  read(key: string): Promise<Entry | null>;
  finish(key: string, fingerprint: string, result: string): Promise<void>;
}
export type Config = {
  environment: "sandbox" | "production";
  productionVerified?: boolean;
  apiKey: string;
  gatewayKey?: string;
  webhookSecret: string;
  terminalId: number;
  dbaId: number;
  installationId: string;
  ownerKey: string;
  origin: string;
  currency: "USD";
  journal: Journal;
  transport?: typeof globalThis.fetch;
  shippingFor?: (intent: string) => Promise<CheckoutSession["shippingAddress"]>;
};
export function client(c: Config) {
  const live = c.environment === "production";
  check(!live || c.productionVerified === true, "production_not_verified");
  check(
    (live || c.environment === "sandbox") &&
      c.apiKey?.trim() &&
      c.webhookSecret?.trim() &&
      c.ownerKey?.trim() &&
      c.installationId?.trim() &&
      c.currency === "USD" &&
      c.journal,
    "invalid_configuration",
  );
  const terminal = { id: Number(id(c.terminalId)) },
    dba = { id: Number(id(c.dbaId)) };
  const dashboard = live
    ? "https://micampdashboard.com"
    : "https://sandbox.micampdashboard.com";
  const gateway = live
    ? "https://gateway.micampdashboard.com"
    : "https://sandbox-gateway.micampdashboard.com";
  function local(url: string) {
    const u = new URL(url);
    check(
      u.origin === c.origin &&
        u.protocol === "https:" &&
        !u.username &&
        !u.password,
      "invalid_return_url",
    );
    return url;
  }
  local(c.origin);
  function form(url: string, path: string) {
    const u = new URL(url);
    check(
      u.origin === dashboard &&
        u.pathname === path &&
        !u.username &&
        !u.password,
      "invalid_form",
    );
    return url;
  }
  async function request(
    path: string,
    body?: unknown,
    method = body === undefined ? "GET" : "POST",
  ) {
    const card = path.startsWith("/payment");
    const multipart = body instanceof FormData;
    try {
      const res = await (c.transport ?? fetch)(
        (card ? gateway : dashboard + "/api") + path,
        {
          method,
          redirect: "error",
          signal: AbortSignal.timeout(15000),
          headers: {
            Authorization:
              "Bearer " + (card ? (c.gatewayKey ?? c.apiKey) : c.apiKey),
            Accept: "application/json",
            ...(!multipart && body !== undefined
              ? { "Content-Type": "application/json" }
              : {}),
          },
          body: multipart ? body : JSON.stringify(body),
        },
      );
      if (!res.ok)
        throw new MiCampError(
          "http_" + res.status,
          [401, 403].includes(res.status)
            ? "credentials"
            : res.status === 429
              ? "busy"
              : res.status >= 500
                ? "down"
                : "rejected",
        );
      const data = (await res.json()) as Record<string, any>;
      check(data && typeof data === "object" && !Array.isArray(data));
      return data;
    } catch (e) {
      if (e instanceof MiCampError) throw e;
      throw new MiCampError(
        "transport",
        e instanceof Error && e.name === "TimeoutError" ? "timeout" : "down",
      );
    }
  }
  const keyFor = (kind: string, key: string) =>
    digest([
      c.environment,
      c.ownerKey,
      c.installationId,
      dba.id,
      terminal.id,
      kind,
      key,
    ]);
  async function once<T>(
    kind: string,
    key: string,
    input: unknown,
    run: () => Promise<T>,
  ): Promise<T> {
    check(typeof key === "string" && key.trim(), "missing_idempotency_key");
    const k = keyFor(kind, key),
      fp = digest(input);
    if (!(await c.journal.claim(k, fp))) {
      const entry = await c.journal.read(k);
      check(entry?.fingerprint === fp, "identity_conflict");
      check(entry.result, "reconciliation_required");
      return JSON.parse(entry.result);
    }
    // Leave an uncertain write claimed, even across process failures.
    const result = await run();
    await c.journal.finish(k, fp, JSON.stringify(result));
    return result;
  }
  async function read<T>(kind: string, key: string): Promise<T> {
    const entry = await c.journal.read(keyFor(kind, key));
    check(entry?.result, "unknown_reference");
    return JSON.parse(entry.result);
  }
  function verify(payload: string, signature: string) {
    check(/^[a-f0-9]{128}$/i.test(signature), "invalid_signature");
    const e = JSON.parse(payload);
    check(
      e &&
        typeof e.module === "string" &&
        typeof e.action === "string" &&
        typeof e.date === "string",
      "invalid_event",
    );
    const expected = createHash("sha512")
      .update(c.webhookSecret + id(e.id) + e.module + e.action + e.date)
      .digest();
    check(
      timingSafeEqual(expected, Buffer.from(signature, "hex")),
      "invalid_signature",
    );
    // data is unsigned. Only use it as a lookup hint.
    return {
      eventId: id(e.id),
      module: e.module as string,
      action: e.action as string,
      reference: id(e.data?.id),
    };
  }
  return {
    c,
    live,
    dba,
    terminal,
    local,
    form,
    request,
    once,
    read,
    verify,
    keyFor,
  };
}
export type Client = ReturnType<typeof client>;
