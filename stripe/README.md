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

Use this adapter with Commerce beta.78 previewMembershipChange, confirmMembershipChange, reviewMembershipChange and reconcileMembership. Resolve credentials per installation. Keep all four operations server-side. The immediate path uses an invoice preview twice with the same proration timestamp, then requests always_invoice and pending_if_incomplete. The renewal path creates a schedule from the current subscription, keeps the current price through period end and releases after one lower-price phase. Pass the original change ID on retries.

Use one fixed licensed unit, automatic collection, matching currency and cadence, and an uncomplicated paid subscription. Reject existing schedules, discounts, tax adjustments, outstanding pending updates and mixed invoices. A downgrade shows the next recurring base amount. An upgrade requires two opposite proration lines for the same item and exact period. Stripe can change between preview and submission. Serialize changes from other tools. Review discrepancies before granting access or attempting another change. If schedule creation succeeds but phase configuration fails, retry the same confirmation within the quote window. Otherwise inspect and release an unchanged orphan schedule in Stripe before reviewing the expired proposal. Never cancel the underlying subscription as cleanup.
