# @absolutejs/commerce-wishes

Wishes/NMI tokenized checkout and refund adapter. `createWishesPayment` accepts private/public keys and optional transaction, query and Collect.js URLs. Raw card details must be collected by the provider; pass only the resulting payment token to the sale operation.

`verifySale({ orderId, amountCents })` queries the merchant report and requires one matching USD sale for the exact amount, with no successful refund/void action. Unknown or ambiguous results remain unresolved and must not be retried as new charges. Applications own durable payment-attempt IDs, access control, settlement ledgers, and webhook replay handling. An order reference alone is not a guarantee of gateway idempotency.

Query contract: https://docs.nmi.com/reference/query. Validate the merchant account’s Wishes endpoints and complete its approved sandbox procedure before enabling live payments. Never ship a private key to the browser.

## Saved cards and monthly charges

```ts
const { card, transaction } = await payment.saveCard({
  agreement: 'recurring',
  charge: { amountCents: 9900, description: 'First month' },
  customerId: account.id,
  idempotencyKey: `start:${account.id}`,
  paymentToken, // from Collect.js
});
// Store `card`. A month later, from the server:
await payment.chargeSavedCard({
  amountCents: 9900,
  card,
  idempotencyKey: `renew:${account.id}:2027-02`,
  initiatedBy: 'merchant',
});
```

- The host decides when and how much to charge, so a month can include usage. There is no gateway-run schedule to keep in step.
- `agreement` is what the payer said yes to: `recurring` for a subscription, `unscheduled` for things like topping up credits. A card saved for one can't be charged under the other.
- Leave `charge` out to check and keep the card without a payment. Pass `replace: true` when the payer changes cards, and store the new `card`.
- `card` is `null` when the payment went through but the gateway didn't confirm keeping the card. The money has moved: record it and ask for the card again.
- An `unknown` outcome may have taken the money. Look it up with `verifySale` before trying again; the gateway doesn't promise that a repeated order reference is charged once.
- `removeSavedCard(customerId)` forgets the card.

These follow the Customer Vault and Credential on File sections of the NMI Payment API, which Wishes says it is compatible with. They have not yet been run against a Wishes account, and the account needs its vault turned on. Try them with a sandbox key before charging anyone.

## Health

Payment errors say what they mean for `@absolutejs/commerce/health`, with a `commerceFailure` property:

- A decline (`response=2`) is `declined`: the gateway working.
- A refused private key is `credentials`.
- The gateway unreachable, slow or failing is `down`, `timeout` or `down`.

The outcome is still `unknown` for anything that isn't a proven decline, so reconcile before retrying, as before. `verifySale` and `verifyDecline` now time out after 30 seconds like the transaction calls. When a report can't be fetched, including a refusal inside a 200, they throw a `WishesReportError` with the status and meaning.
