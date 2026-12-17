# @absolutejs/commerce-nmi

Server-side NMI adapter for Bun and Node. Install alongside @absolutejs/commerce.

```ts
import {createNmiPayment, fortPointProfile} from '@absolutejs/commerce-nmi';

const gateway = createNmiPayment({
  profile: fortPointProfile,
  apiKey: process.env.NMI_API_KEY,
  queryKey: process.env.NMI_QUERY_KEY,
});
const result = await gateway.queryTransaction(transactionId);
if (result.data) {
  const {cardLastFour, networkTokenLastFour} = result.data;
  // Store both suffixes against this specific transaction.
}
```

Use a server-controlled profile. For another compatible brand start with
`{gatewayBase: 'https://gateway.example', features: ['query']}`.
Only opt into verified features for that merchant. The Fort Point preset describes
the protocol surface and cannot grant account permissions. Origins must support
the same paths and wire formats. Different authentication, paths or semantics
require additional adapter code. Never derive a host from a shopper request.

* Query uses Classic /api/query.php and an explicit query key. Only a valid
  empty report signifies absence. Reconcile ambiguous responses before retrying.
* Card operations use /api/v5 and USD cents. Collect payment tokens with the
  provider's hosted fields. Never pass card numbers. New and saved sales need
  sale and vault. Validation needs validation and vault. Enable threeDS for
  authenticated requests. Store the initial transaction ID for merchant renewals.
* refund and void are distinct capabilities. Persist operation IDs and authorize
  mutations in the host. A transaction response can be a decline. Inspect
  transactionApproved and verify expected IDs before fulfillment.
* invoiceRequest returns a raw v5 Response for invoices or products. Check status,
  validate the response and supply idempotency keys for creation and sending.
  readInvoiceReport needs invoices and query. sendClassicInvoiceUpdate additionally
  requires classicInvoiceUpdate for gateways supporting persisted line edits.
* verifyNmiSignature checks the exact raw body and Webhook-Signature header.
  The host must deduplicate event IDs, enforce replay policy and reconcile events.

Keep API keys, query keys, webhook secrets and raw responses on the server.
Use gateway-approved sandbox credentials and verify each operation before enabling live payments.
