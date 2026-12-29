import { Database } from "bun:sqlite";
import { createMiCampPayment } from "../src";
import { sqliteJournal } from "../src/sqlite";
function required(key: string) {
  const value = process.env["MICAMP_" + key];
  if (!value?.trim()) throw new Error("Missing MICAMP_" + key);
  return value;
}
const origin = required("ORIGIN");
const provider = createMiCampPayment({
  environment: "sandbox",
  apiKey: required("API_KEY"),
  gatewayKey: process.env.MICAMP_GATEWAY_KEY,
  webhookSecret: required("WEBHOOK_SECRET"),
  terminalId: Number(required("TERMINAL_ID")),
  dbaId: Number(required("DBA_ID")),
  origin,
  currency: "USD",
  ownerKey: "sandbox",
  installationId: "sandbox",
  journal: sqliteJournal(new Database(":memory:")),
});
for (const uiMode of ["elements", "embedded", "hosted"] as const) {
  const result = await provider.createCheckout({
    uiMode,
    idempotencyKey: crypto.randomUUID(),
    lineItems: [{ amountCents: 100, quantity: 1, name: "Integration check" }],
  });
  if (uiMode === "elements" ? !result.clientSecret : !result.url)
    throw Error("Missing checkout details");
  console.log(uiMode, "created");
}
console.log("Sandbox launches verified. No payment submitted.");
