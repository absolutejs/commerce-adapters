// Opt-in only. No real keys or PANs. Run with a dedicated Stripe sandbox.
import { chromium } from "playwright";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { once } from "node:events";
import assert from "node:assert/strict";
import Stripe from "stripe";
import { createStripePayment } from "@absolutejs/commerce-stripe";
import { membership } from "./membership.mjs";
import { PGlite } from "@electric-sql/pglite";

const key = process.env.STRIPE_TEST_KEY,
  publishable = process.env.STRIPE_TEST_PUBLISHABLE_KEY;
delete process.env.STRIPE_TEST_KEY;
delete process.env.STRIPE_TEST_PUBLISHABLE_KEY;
if (!/^(sk|rk)_test_/.test(key) || !publishable?.startsWith("pk_test_"))
  throw Error("Matching test keys required");
const api = new Stripe(key, { maxNetworkRetries: 1, timeout: 20000 });
const adapter = createStripePayment({
  secretKey: key,
  webhookSecret: "unused",
});
const cleanup = [];
let phase = "initialization";

async function fillCard(page, number) {
  let selected = false;
  for (let i = 0; i < 100; i++) {
    await page.waitForTimeout(500);
    for (const f of page.frames()) {
      if (!f.url().startsWith("https://js.stripe.com/")) continue;
      const input = f.locator('input[autocomplete="cc-number"]').first();
      if (await input.isVisible()) {
        await input.fill(number);
        await f.locator('input[autocomplete="cc-exp"]').fill("1234");
        await f.locator('input[autocomplete="cc-csc"]').fill("123");
        const zip = f.locator('input[autocomplete*="postal-code"]').first();
        if (await zip.isVisible()) await zip.fill("10001");
        return;
      }
      const tab = f.getByText("Card", { exact: true }).first();
      if (!selected && (await tab.isVisible())) {
        await tab.click();
        selected = true;
      }
    }
  }
  throw Error("Missing card form");
}
async function authenticate(page) {
  for (let n = 0; n < 90; n++) {
    const acs = page
      .frames()
      .find((f) => f.url().startsWith("https://testmode-acs.stripe.com/"));
    if (acs) {
      const finish = acs.getByRole("button", {
        name: /^complete( authentication)?$/i,
      });
      await finish.waitFor();
      // Use keyboard activation after the test challenge loads. Its frame animates into view.
      await acs.waitForLoadState("load");
      await finish.focus();
      await finish.press("Enter");
      console.log("Authenticated test challenge");
      return;
    }
    await page.waitForTimeout(500);
  }
  throw Error("Missing Stripe test authentication");
}

async function run() {
  const pg = new PGlite();
  cleanup.push(() => pg.close());
  const html = readFileSync(new URL("billing.html", import.meta.url));
  const element = readFileSync(
    new URL(import.meta.resolve("@absolutejs/commerce-stripe/element")),
  );
  const server = createServer((req, res) => {
    const path = req.url.split("?")[0];
    if (!["/element.js", "/billing"].includes(path))
      return res.writeHead(404).end();
    res.writeHead(200, {
      "content-type":
        path === "/element.js" ? "application/javascript" : "text/html",
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
    });
    res.end(path === "/element.js" ? element : html);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanup.push(() => server.close());
  const origin = "http://127.0.0.1:" + server.address().port;
  const browser = await chromium.launch({
    executablePath: process.env.CHROME_BIN || undefined,
    headless: !process.argv.includes("--headed"),
  });

  cleanup.push(() => browser.close());
  phase = "fixture";
  const name = "Commerce browser " + crypto.randomUUID();
  const clock = await api.testHelpers.testClocks.create({
    name,
    frozen_time: Math.floor(Date.now() / 1000),
  });
  cleanup.push(() => api.testHelpers.testClocks.del(clock.id));
  const product = await api.products.create({ name });
  const archive = () => api.products.update(product.id, { active: false });
  cleanup.push(archive);
  const price = await api.prices.create({
    currency: "usd",
    unit_amount: 1000,
    product: product.id,
    recurring: { interval: "month" },
  });
  cleanup.splice(-1, 0, () => api.prices.update(price.id, { active: false }));
  const customer = await api.customers.create({
    test_clock: clock.id,
    payment_method: "pm_card_mastercard",
    invoice_settings: { default_payment_method: "pm_card_mastercard" },
  });
  assert(!clock.livemode && !customer.livemode);
  const original = customer.invoice_settings.default_payment_method;
  assert(original);
  const sub = await api.subscriptions.create({
    customer: customer.id,
    items: [{ price: price.id }],
  });
  const other = await api.subscriptions.create({
    customer: customer.id,
    items: [{ price: price.id }],
    default_payment_method: original,
  });
  const { self, action } = await membership(pg, adapter, sub, price);
  const page = await browser.newPage({
    locale: "en-US",
    viewport: { width: 1200, height: 920 },
  });
  page.setDefaultTimeout(60000);

  const save = page.getByRole("button", { name: "Save test card" });
  const wait = async (text) => {
    try {
      await page
        .getByText(text, { exact: true })
        .waitFor({ state: "visible", timeout: 65000 });
    } catch (error) {
      const u = new URL(page.url());
      const state = await page
        .locator("[role=status]")
        .textContent({ timeout: 1500 })
        .catch(() => "absent");
      console.log(
        "stage",
        phase,
        u.origin === origin,
        u.searchParams.has("membership_action"),
        [
          "error",
          "absent",
          "ready",
          "saved",
          "submitting",
          "interrupted",
          "rejected",
        ].includes(state)
          ? state
          : "other",
        returns,
        attempts,
      );
      if (setup) {
        const a = await action(setup.actionId);
        console.log(
          "Stripe",
          (await api.setupIntents.retrieve(a.setupId)).status,
          a.status,
        );
      }
      throw error;
    }
  };
  const checkCaller = ({ frame }) =>
    assert(
      frame === page.mainFrame() && new URL(frame.url()).origin === origin,
    );
  let setup,
    redirect = false,
    attempts = 0,
    returns = 0;
  await page.exposeBinding("startCard", async (source) => {
    checkCaller(source);
    assert(!setup);
    const summary = await self.summary();
    setup = await self.beginCard({ version: summary.version, consent: true });
    return { setup, publishable, redirect };
  });
  await page.exposeBinding("applyCard", async (source, id) => {
    checkCaller(source);
    assert(id === setup.actionId);
    assert.equal(page.url(), origin + "/billing");
    await self.finishCard(id);
    attempts++;
    if (attempts === 1) throw Error("Simulated response loss after commit");
  });
  page.on("framenavigated", (frame) => {
    if (
      frame === page.mainFrame() &&
      frame.url().startsWith(origin + "/billing?") &&
      new URL(frame.url()).searchParams.get("membership_action") ===
        setup?.actionId &&
      new URL(frame.url()).searchParams.has("setup_intent_client_secret") &&
      new URL(frame.url()).searchParams.get("redirect_status") === "succeeded"
    )
      returns++;
  });
  const dispatch = async () => {
    const previous = await save.getAttribute("data-submits");
    await save.click();
    await page.waitForFunction(
      (previous) =>
        Number(document.querySelector("button")?.dataset.submits) >
        Number(previous),
      previous,
      { timeout: 3000 },
    );
  };
  async function verify() {
    const row = await action(setup.actionId);
    assert.equal(row.status, "applied");
    assert.equal(page.url(), origin + "/billing");
    const intent = await api.setupIntents.retrieve(row.setupId);
    assert.equal(intent.customer, customer.id);
    assert(intent.payment_method && intent.payment_method !== original);
    assert.equal(intent.status, "succeeded");
    assert.equal(
      (await api.subscriptions.retrieve(sub.id)).default_payment_method,
      intent.payment_method,
    );
    assert.equal(
      (await api.customers.retrieve(customer.id)).invoice_settings
        .default_payment_method,
      original,
    );
    assert.equal(
      (await api.subscriptions.retrieve(other.id)).default_payment_method,
      original,
    );
    assert.equal((await self.summary()).pendingAction, null);
    return intent.payment_method;
  }
  phase = "decline";
  await page.goto(origin + "/billing");
  await wait("ready");
  await fillCard(page, "4000000000000002");
  await dispatch();
  await wait("rejected");
  const rejected = await action(setup.actionId);
  assert.equal(rejected.status, "created");
  assert.equal(attempts, 0);
  const declined = await api.setupIntents.retrieve(rejected.setupId);
  assert.equal(declined.last_setup_error?.code, "card_declined");
  assert.equal(
    (await api.subscriptions.retrieve(sub.id)).default_payment_method,
    sub.default_payment_method,
  );
  console.log("Declined setup left subscription unchanged");
  phase = "retry";
  await fillCard(page, "4242424242424242");
  await dispatch();
  await wait("interrupted");
  assert.equal(attempts, 1);
  const first = await verify();
  phase = "reload";
  await page.reload();
  await wait("saved");
  assert.equal(attempts, 2);
  assert.equal(await verify(), first);
  console.log("Retry, interrupted response and reload verified");
  phase = "3DS";
  redirect = true;
  setup = undefined;
  await page.goto(origin + "/billing");
  await wait("ready");
  await fillCard(page, "4000002500003155");
  await dispatch();
  await authenticate(page);
  phase = "redirect";
  await wait("saved");
  assert(returns > 0);
  assert.equal(attempts, 3);
  assert.notEqual(await verify(), first);
  console.log("3DS, redirect, scrubbed URL and sibling isolation verified");
}
try {
  await run();
} catch (e) {
  console.error("Failed at", phase, e.name, e.type || "", e.code || "");
  process.exitCode = 1;
} finally {
  let failures = 0;
  for (const clean of cleanup)
    try {
      await clean();
    } catch {
      failures++;
    }
  if (failures) process.exitCode = 1;
  console.log("Cleanup failures", failures);
}
