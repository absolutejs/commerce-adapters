# @absolutejs/commerce-wishes

Wishes/NMI tokenized checkout and refund adapter. `createWishesPayment` accepts private/public keys and optional transaction/query URLs. Raw card details must be collected by the provider; pass only the resulting payment token to the sale operation.

`verifySale({ orderId, amountCents })` queries the merchant report and requires one matching USD sale for the exact amount, with no successful refund/void action. Unknown or ambiguous results remain unresolved and must not be retried as new charges. Applications own durable payment-attempt IDs, access control, settlement ledgers, and webhook replay handling. An order reference alone is not a guarantee of gateway idempotency.

Query contract: https://docs.nmi.com/reference/query. Validate the merchant account’s Wishes endpoints and complete its approved sandbox procedure before enabling live payments. Never ship a private key to the browser.

## Health

Payment errors say what they mean for `@absolutejs/commerce/health`, with a `commerceFailure` property:

- A decline (`response=2`) is `declined`: the gateway working.
- A refused private key is `credentials`.
- The gateway unreachable, slow or failing is `down`, `timeout` or `down`.

The outcome is still `unknown` for anything that isn't a proven decline, so reconcile before retrying, as before. `verifySale` and `verifyDecline` now time out after 30 seconds like the transaction calls. When a report can't be fetched, including a refusal inside a 200, they throw a `WishesReportError` with the status and meaning.
