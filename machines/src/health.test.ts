import { expect, test } from "bun:test";
import { createMemoryBridgeStore, type BridgeInfo } from "./bridge";
import { createMachineHealthChecks } from "./health";

const MINUTE = 60_000;
const info: BridgeInfo = {
  capabilities: ["raw-tcp"],
  hostname: "shop-pc",
  platform: "win32",
  version: "0.3.0",
};

const setup = () => {
  let at = Date.parse("2026-12-21T12:00:00Z");
  const store = createMemoryBridgeStore({ now: () => new Date(at) });
  const checks = createMachineHealthChecks({
    bridges: () => ["shop"],
    now: () => at,
    store,
  });
  const run = (name: string) => {
    const check = checks.find((entry) => entry.name === name);
    if (!check) throw new Error(name);
    return check.check();
  };
  return {
    advance: (ms: number) => {
      at += ms;
    },
    run,
    store,
  };
};

const action = { host: "10.0.0.5", kind: "raw-tcp" as const };
const job = (reference: string) => ({
  action,
  bridgeId: "shop",
  files: [],
  reference,
});

test("an online bridge with nothing wrong passes", async () => {
  const { run, store } = setup();
  await store.heartbeat("shop", info);
  expect((await run("machines_bridges")).status).toBe("pass");
  expect((await run("machines_jobs")).status).toBe("pass");
});

test("a bridge that never connected warns; with work waiting it fails", async () => {
  const { run, store } = setup();
  expect((await run("machines_bridges")).status).toBe("warn");
  await store.enqueue(job("order-1"));
  const result = await run("machines_bridges");
  expect(result.status).toBe("fail");
  expect(result.message).toContain("never connected");
});

test("offline with jobs waiting fails and says so", async () => {
  const { advance, run, store } = setup();
  await store.heartbeat("shop", info);
  await store.enqueue(job("order-1"));
  advance(20 * MINUTE);
  const result = await run("machines_bridges");
  expect(result.status).toBe("fail");
  expect(result.message).toContain(
    "offline since 20 min ago with 1 job waiting",
  );
});

test("problems the agent reports warn", async () => {
  const { run, store } = setup();
  await store.heartbeat("shop", {
    ...info,
    problems: ["cannot serve telemetry webhooks on 8787: address in use"],
  });
  const result = await run("machines_bridges");
  expect(result.status).toBe("warn");
  expect(result.message).toContain("address in use");
  expect(result.observed).toMatchObject({ withProblems: ["shop"] });
});

test("a job queued too long while the bridge is online fails", async () => {
  const { advance, run, store } = setup();
  await store.enqueue(job("order-1"));
  advance(11 * MINUTE);
  await store.heartbeat("shop", info);
  const result = await run("machines_jobs");
  expect(result.status).toBe("fail");
  expect(result.message).toContain("queued for bridge shop");
});

test("failures in a row fail; one failure warns; a success clears it", async () => {
  const { run, store } = setup();
  await store.heartbeat("shop", info);
  const finish = async (ok: boolean) => {
    const queued = await store.enqueue(job("order"));
    await store.complete(
      queued.id,
      ok
        ? { detail: "sent", ok: true }
        : { error: "10.0.0.5:9100 unreachable", ok: false },
    );
  };
  await finish(false);
  expect((await run("machines_jobs")).status).toBe("warn");
  await finish(false);
  await finish(false);
  const failing = await run("machines_jobs");
  expect(failing.status).toBe("fail");
  expect(failing.message).toContain("unreachable");
});

test("a job claimed and never reported warns", async () => {
  const { advance, run, store } = setup();
  await store.enqueue(job("order-1"));
  await store.claim("shop", 1);
  advance(16 * MINUTE);
  await store.heartbeat("shop", info);
  const result = await run("machines_jobs");
  expect(result.message).toContain("never reported");
});
