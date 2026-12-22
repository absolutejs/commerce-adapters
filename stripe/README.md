# @absolutejs/commerce-stripe

[Stripe](https://stripe.com) payment + checkout adapter for
[`@absolutejs/commerce`](https://github.com/absolutejs/commerce). Implements the
`PaymentProvider` contract: create embedded **or** hosted checkout sessions
(with shipping, discounts, and automatic tax + graceful fallback), mint one-off
coupons, idempotent refunds, and verify webhooks into normalized checkout and
payment-dispute events. Disputes retain only provider-neutral identity, amount,
reason, status, and evidence deadline for the commerce aftercare case substrate.

```ts
import { createStripePayment } from "@absolutejs/commerce-stripe";

const payments = createStripePayment({
  secretKey: process.env.STRIPE_SECRET_KEY!,
  webhookSecret: process.env.STRIPE_WEBHOOK_SECRET!,
});

const { clientSecret } = await payments.createCheckout({
  idempotencyKey: "checkout-attempt-123",
  uiMode: "embedded",
  returnUrl: `${origin}/return?session_id={CHECKOUT_SESSION_ID}`,
  lineItems: [{ name: "Classic Tee", amountCents: 4000, quantity: 1 }],
  shipping: { mode: "collect", countries: ["US", "CA"], flatAmountCents: 600 },
  automaticTax: true,
});

// In your webhook route (pass the raw body):
const event = await payments.verifyWebhook(rawBody, signature);
if (event.isComplete) fulfil(event.session); // normalized, gateway-agnostic
```

During signing-secret rotation, pass `webhookSecrets` in newest-first order and
use `onWebhookSecretVerified` to record which retained version matched. Managed
platforms can use `createStripeWebhookEndpointManager` to stage an endpoint as
disabled, persist its one-time signing secret, verify local retrieval, and only
then enable delivery.

`submitDisputeEvidence()` uploads every clean attachment with Stripe purpose
`dispute_evidence`, maps provider-neutral text and file purposes onto the
Dispute evidence fields, and updates the exact dispute. File and dispute calls
receive stable host-owned idempotency keys. `submit: false` stages evidence for
review; `submit: true` sends it to the payment network. The host application keeps the latter
behind a separate default-off gate.

`reconcileDisputeEvidence()` retrieves the exact Stripe Dispute and compares
the intended normalized text and file-purpose fields with Stripe's retained
evidence. It reports whether the effect applied, maps provider file IDs back to
host attachment IDs, and derives staged/submitted state from `has_evidence` and
`submission_count`. It also reports only the mismatched field/purpose names and
missing/different reason, never the expected or observed customer values. Hosts
can therefore explain and reconcile an ambiguous update before
deciding whether the stable-idempotency submission may be retried.

## License

Apache-2.0.

Hosts can pass `httpClient: Stripe.createFetchHttpClient(guardedFetch)` to both
`createStripePayment` and `createStripeWebhookEndpointManager`. This keeps Stripe
requests behind the host's outbound network policy without replacing checkout,
webhook verification, or stable provider idempotency handling.

## Delayed payments

Keep checkout.session.async_payment_succeeded and checkout.session.async_payment_failed enabled for delayed methods. A completed session can still be unpaid. Fulfill only after isComplete becomes true. Review orders processed by older versions against provider settlement records before fulfillment. Upgrading leaves historical orders unchanged.

## Read-only reconciliation

Use `await payment.readSettlement(sessionId)` with Commerce reconciliation. The reader verifies the expanded payment intent and latest charge. A refunded, disputed or incomplete charge cannot authorize recovery. Commerce requires live mode and checks the session metadata against the owner and intent. Keep the observation private.

## Review a dispute

Use `await payment.readDispute(providerDisputeId)` on the original merchant installation to retrieve a fresh normalized dispute for Commerce review. This read-only lookup uses the same payment identity and deadline normalization as webhook verification. Keep the account credentials server-side. Require operator authorization and an exact case match before recognizing a late win.

## Recurring membership events

Route signed invoice and customer.subscription notifications to verifySubscriptionEvent using the installation's secret. Pass the resulting subscription reference to readSubscription through Commerce beta.77 reconcileMembershipEvent. The signed body identifies what to refresh. Only the live subscription and expanded invoice establish access. Use fixed recurring prices, one unit per subscription and one Stripe account per installation. Review unsupported multi-line and prorated billing manually. Keep retries and cancellation scheduling in Stripe. The checkout event reader rejects subscription notifications.

## Changing a recurring plan

Use this adapter with Commerce beta.80 previewMembershipChange, confirmMembershipChange, reviewMembershipChange and reconcileMembership. Resolve credentials per installation. Keep all four operations server-side. The immediate path uses an invoice preview twice with the same proration timestamp, then requests always_invoice and pending_if_incomplete. The renewal path creates a schedule from the current subscription, keeps the current price through period end and releases after one lower-price phase. Pass the original change ID on retries.

## Discounted memberships and add-ons in beta.22

Upgrade Commerce to beta.79 with this adapter. One subscription grants one membership. For multiple items, supply an installation-specific server lookup. Map the membership by subscription item ID and every add-on by stable name, subscription item ID, price ID and quantity. Keep this mapping available for webhooks and recovery. Single-item subscriptions work without a mapping.

```ts
const stripe = createStripePayment({
  secretKey,
  webhookSecret,
  membershipItems: (subscriptionId) => verifiedMappings.get(subscriptionId),
});
// Example entry in verifiedMappings
verifiedMappings.set("sub_example", {
  membershipItemId: "si_plan",
  addOns: [
    {
      name: "storage",
      itemId: "si_storage",
      priceId: "price_storage",
      quantity: 2,
    },
  ],
});
```

Use distinct fixed licensed prices, one membership unit and matching currencies, billing windows and cadence. Both schedule phases retain add-on quantities, tax rates, automatic tax settings and existing discount IDs. Existing schedules, paginated or ambiguous item sets, unmapped lines, billing credits, unresolved tax and discounts that cannot be carried forward by ID require review. Keep changes serialized per subscription.

An upgrade uses two opposite proration lines for the membership item. Stripe can embed discounts directly in the amounts. Never subtract them again. Zero totals need explicit discount evidence. A downgrade uses a Stripe renewal preview with proration disabled and the entire invoice as the customer ceiling. Check Commerce's migration guide for confirmation, settlement and review. If schedule creation succeeds but configuring its phases fails, retry the same confirmation within its window. Review any unfinished schedule in Stripe before releasing it. Do not cancel the subscription as cleanup.

## Guarded renewals in beta.25

Pair beta.25 with Commerce beta.81. Stop old workers before upgrading and inspect previously released but unattempted invoices privately. An invoice without an explicit auto_advance state requires review.

Resolve the adapter for the original installation. Only trusted server code should hold this capability. Commerce calls armRenewals during binding or explicit migration. The adapter checks customer, subscription, current plan, currency, collection mode, existing invoices and ownership. It records the membership ID in subscription metadata and sets pause_collection to keep_as_draft indefinitely. This affects future invoices. Resolve any earlier draft or open invoices separately.

A scheduled Commerce worker is mandatory. Do not depend on subscription webhooks for draft delivery. The adapter validates the current invoice, mapping and period, then finalizes with auto_advance disabled. After Commerce accepts the final amount the adapter enables auto_advance only for that open invoice. It then rechecks the exact invoice and makes the first off-session payment using an invoice-specific idempotency key. Stripe handles subsequent retries. Review successful authentication and actual payment status before enabling access. Inspect Stripe failures and customer authentication requirements. Verify this lifecycle with your Stripe account and test clock before enabling live traffic. Other integrations, manual Dashboard actions and customer balance applications at finalization are outside this guard. Disable competing invoice automation.

Upgrades require an audited window with 24 hours or more remaining. The adapter rejects outstanding invoices, removes the hold for the approved update and restores it in finally. The Commerce worker recovers expired windows. An outage during an open window can leave collection unpaused until recovery. Alert on worker delays and check Stripe directly if a window cannot be closed. Never treat an upgrade submission reference as proof of payment.

### Sandbox checks

In a dedicated Stripe sandbox set STRIPE_TEST_KEY to a test secret with billing and test clock permissions. Run these commands from the adapter source directory. Each creates temporary Stripe resources, can emit test webhooks and deletes its clock and archives catalog fixtures on exit. Inspect the sandbox after a forced shutdown. Enable retries in the sandbox for the decline case.

```sh
bun scripts/renewal-clock.ts
bun scripts/renewal-clock.ts --changes
bun scripts/renewal-clock.ts --recovery
```

## Embedded membership cards in beta.26

Pair with Commerce beta.82. Use the [self-service server](https://github.com/absolutejs/commerce#membership-self-service-in-beta82) to issue and finish card setups. Import the browser helper from the dedicated element entry point. Pass an initialized Stripe.js instance for the same installation. This works with a DOM container in any frontend framework.

```ts
import {
  mountMembershipCard,
  takeMembershipCardReturn,
} from "@absolutejs/commerce-stripe/element";

// On the return page, before analytics or third-party scripts
const returned = takeMembershipCardReturn();
if (returned) await api.finishCard(returned);

// After explicit consent to save this card for future subscription payments
const setup = await api.beginCard({ version: summary.version, consent: true });
const card = mountMembershipCard({
  stripe,
  setup,
  container,
  returnUrl: "/account/billing",
  finish: (actionId) => api.finishCard(actionId),
});
// Await card.submit() from the submit handler.
// Call card.destroy() on unmount.
```

Here api is your authenticated application client. Its methods must throw on unsuccessful HTTP responses. Awaiting submit covers both Stripe confirmation and server application. After a network failure in finish, retry submit on the same mounted form or retry finishCard with the action ID. The helper rejects overlapping submissions and strips setup parameters on return. Use a fixed, same-origin HTTPS return route, exclude its query string from logs, and set a no-referrer policy. Keep client secrets in memory and out of logs, caches, storage and application URLs. Never collect raw card data yourself.

The adapter checks the live SetupIntent, metadata, customer, attached card, subscription, price, item mapping and guard. It updates only the subscription default. Stripe attaches the method to its customer. The adapter leaves the customer-wide default, other subscriptions and existing cards alone. Stripe manages payment retries. Changing a card does not by itself restore access or pay an invoice.

Run `bun scripts/renewal-clock.ts --self-service` in the test environment above for card setup, cross-action rejection and cancellation checks. The default clock suite also verifies a declined renewal followed by a subscription-specific card replacement and Stripe retry.

## Verify the hosted Payment Element

Run the opt-in [browser regression suite](./scripts/browser) against a **dedicated Stripe sandbox** with matching test keys. This creates subscriptions and can trigger test webhooks. The suite refuses live keys. Ordinary package builds and CI do not contact Stripe through this suite.

From the adapter checkout, provide STRIPE_TEST_KEY and STRIPE_TEST_PUBLISHABLE_KEY through the environment. Use Node 22 or later, Bun 1.4.2 and Chromium. Set CHROME_BIN to a local Chrome executable or install Chromium for Playwright.

```sh
cd stripe/scripts/browser
bun install --frozen-lockfile --ignore-scripts --omit=optional --omit=peer
node runner.mjs
```

Use `node runner.mjs --headed` to observe the flow. The private fixture pins published versions in its own package.json and bun.lock. Update both to test a new release. It uses the real Payment Element, a local loopback page and an in-memory PostgreSQL database. It exercises a decline and retry, response loss after Commerce commits, a page refresh, Stripe test authentication and redirect recovery. The redirect case explicitly requests a full Stripe.js return so the page must consume and remove the setup parameters. The shipped helper normally requests redirects only when required.

Keep Save clear of the resizing payment form. The fixture checks that the submit handler actually runs before waiting for confirmation. It verifies the SetupIntent and subscription against Stripe and checks a second subscription and the customer default after each change. It deletes the test clock and archives the test price and product in cleanup. After a forced shutdown inspect the sandbox for leftover Commerce browser fixtures. Repeat the flow on your own HTTPS origin to verify your authentication, routing and cookie settings.

## Health

Covered by `@absolutejs/commerce/health` (`commerce_checkout`, `commerce_payments`, `commerce_webhooks`, `commerce_renewals`). The provider is named `stripe`, so it's judged by itself. Commerce reads stripe-node's error `type` and status:

- A refused key fails at once.
- A used-up account (402, not a card decline) is `allowance`.
- `StripeConnectionError` is `down`.
- A declined card is the provider working.

Nothing is swallowed:

- A failed line-item lookup is thrown instead of returning a paid session with no items, and Stripe retries the event.
- `readSettlement` throws when it can't ask Stripe. Commerce treats that as unavailable, as before, and records why.
- A subscription event sent to the payment-event handler is marked `rejected`: a routing setup problem, not a forgery.
