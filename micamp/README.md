# @absolutejs/commerce-micamp

Public beta for USD merchants. Production is disabled by default. See [implementation and verification plan](PLAN.md). The upstream [MiCamp collection](https://developers.micampdashboard.com/) documents the requests. Sandbox certification is pending.

Install with `bun add @absolutejs/commerce@beta @absolutejs/commerce-micamp@beta`.

## Server setup

Run `bun install --frozen-lockfile` at the adapter repository root. Run `bun run check:package` in this directory. Use the matching Commerce checkout with the optional storefront `uiMode` and MiCamp settlement reader support. Older core versions default to hosted checkout and cannot recover MiCamp settlements.

Apply `journalSchema` as a reviewed database migration before enabling any routes. Use a shared database and an independent autocommit connection. A rollback of a Commerce transaction must never undo a claim for an external write. The sample pool uses the node-postgres query signature.

```ts
import { createMiCampPayment, postgresJournal } from "@absolutejs/commerce-micamp";

const payment = createMiCampPayment({
  environment: "sandbox",
  apiKey: secrets.dashboard,
  gatewayKey: secrets.gateway,
  webhookSecret: secrets.endpoint,
  dbaId: installation.dbaId,
  terminalId: installation.terminalId,
  origin: "https://shop.example.com",
  currency: "USD",
  ownerKey: installation.ownerKey,
  installationId: installation.id,
  journal: postgresJournal((sql, params) => pool.query(sql, params)),
  shippingFor: intent => addresses.readValidated(installation, intent),
});
```

Resolve the installation and the matching secrets on the server for every operation. Use one provider per tenant, installation, environment and terminal. Do not accept this configuration from the browser. Keep these identities stable across retries. Use a separate account for testing. Production requires explicit `productionVerified: true` after reviewing [the plan](PLAN.md).

For a single Bun process, `sqliteJournal(db)` from `@absolutejs/commerce-micamp/sqlite` accepts a persistent Bun SQLite database. In-memory databases are for tests. Restrict and encrypt journal storage and backups. The records include checkout addresses, limited-life browser tokens, URLs and agreement identifiers. Never log them. Keep journal entries for the entire retry, settlement and refund lifecycle.

## Checkout

Return the instance from Commerce's server-owned `paymentFor` and `readerFor` functions. Keep installation and host feature gates in place. Use `service.checkout({...request, uiMode: "elements"})` to retain cart validation, holds and discount allocation. The storefront requests US shipping. Collect and validate an address before payment and associate it with the intent via `shippingFor`. For digital purchases using the lower-level API, omit shipping.

```ts
const checkout = await payment.createCheckout({
  idempotencyKey: intent.id,
  metadata: { checkoutIntentId: intent.id, ownerKey: installation.ownerKey },
  uiMode: "elements",
  currency: "USD",
  lineItems: intent.serverResolvedItems,
  returnUrl: "https://shop.example.com/payment/return",
});
const session = await payment.retrieveCheckout(checkout.id);
```

Only return the checkout result and trusted total to the authorized shopper. The server uses a scoped external reference and requires the matching transaction on readback. Local coupons support integer percentages or fixed USD cents. Handle taxes before quoting. Automatic tax, zero-dollar payments and generic subscription-mode checkout are rejected. Hosted Fields requires a fresh launch after its 15-minute token expires. Reconcile the old attempt and explicitly close it before opening a new one.

## Browser

Load [HostedFields.js](https://micampdashboard.com/js/HostedFields.js) as a classic script on the checkout route after reviewing the script policy. Pass the global `HostedFields` binding directly. Supply five distinct empty divs. The adapter never creates a local payment input.

```ts
import { mountFields, mountForm } from "@absolutejs/commerce-micamp/browser";

const controls = mountFields(HostedFields, {
  id: checkout.id,
  clientSecret: checkout.clientSecret,
  amountCents: totalFromServer,
  targets: {
    cardHolderName: "#holder", cardNumber: "#number",
    cardExpiration: "#expiry", cardCvv: "#cvv", submit: "#submit",
  },
  shipping: validatedShipping,
  onEvent(name) {
    if (name === "submit.result") void refreshFromServer();
  },
});
// On unmount
controls.destroy();
```

For `embedded`, use `mountForm(container, checkout.url, "sandbox")` and call its returned cleanup function on unmount. The same helper handles vault and ACH forms. For `hosted`, navigate to the returned URL. Never execute provider HTML from API responses. Isolate the checkout page from third-party tags, restrict script and frame origins, disable session recording and redact tokens and return parameters. Validate PCI scope with the acquirer.

## Native billing

Use `beginSubscription` after recording explicit recurring consent. Bind the returned enrollment ID to an authenticated user and a single-use return state on the server. Embed the returned URL using `mountForm`. On a successful, CSRF-checked return, supply the customer and card IDs as lookup hints. The service reads the customer and card from MiCamp, verifies the configured DBA and checks the resulting schedule against the frozen terms.

```ts
const enrollment = await payment.beginSubscription({
  idempotencyKey: agreement.id, consentReference: agreement.consentId,
  firstName, lastName, email, returnUrl: signedReturnUrl,
  name: "Membership", amountCents: 2900, interval: "month",
  start: agreement.firstBillingDate, end: agreement.lastBillingDate,
  maxPayments: 12,
});
// Later, after validating state and session ownership
const schedule = await payment.finishSubscription(
  storedEnrollmentId, returnedCustomerId, returnedCardId,
);
```

Use ISO calendar dates. Schedule creation enrolls the customer for MiCamp to charge them. It does not collect a separate initial payment. Keep authorization checks on every schedule, saved card and dispute method. Use `retrieveSchedule` for current status, `listSchedules` for a page and `updateSchedule` for name and price changes with fresh consent. Do not schedule a second local renewal worker. Keep automated access grants disabled pending reliable cycle identification. No cancellation endpoint is assumed.

## Webhooks and operational review

Register separate endpoints and secrets in the dashboard. Pass the raw payload and Webhook-Signature to Commerce's `processWebhook` for checkout and supported disputes. The documented signature omits data. The adapter verifies the envelope, retrieves current state independently and derives receipt identity from the verified resource and state. Rate-limit callbacks and preserve Commerce receipt deduplication. Never grant access based on browser events or return parameters. Route refund and recurring notices to `verifyNotice` separately. Store review results durably and deduplicate by verified transaction ID. Reconcile mismatches manually.

Use `refundBySession` with the same stable operation key on retries. Persist the returned amount and refund ID and poll `retrieveRefund` for pending results. Serialize refunds per order. Only issue amounts allowed by current captured balance. Use `stageEvidence` with operator-selected files and case ID, then `submitEvidence` with the same stage key after human review. The evidence helpers are separate from Commerce's automatic evidence workflow. Neither ACH reports nor saved-card authorizations trigger fulfillment.

If a mutation is ambiguous the journal leaves its result null. Pause operations on the affected resource, compare the stored intent with dashboard history and API reads, then have an authorized operator reconcile the record. Never remove the claim or issue another key to bypass the block.
