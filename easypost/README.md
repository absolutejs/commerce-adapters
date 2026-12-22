# @absolutejs/commerce-easypost

[EasyPost](https://www.easypost.com) shipping adapter for
[`@absolutejs/commerce`](https://github.com/absolutejs/commerce). Implements the
`ShippingProvider` contract — rates, one-call cheapest-label purchase, and
tracking — so a shop can buy and print real carrier labels.

```ts
import { createEasyPostProvider } from "@absolutejs/commerce-easypost";

const shipping = createEasyPostProvider({
  apiKey: process.env.EASYPOST_API_KEY!,
});

const label = await shipping.buyCheapestLabel({
  from: shopAddress,
  to: customerAddress,
  parcel: { lengthIn: 12, widthIn: 9, heightIn: 2, weightOz: 8 },
});
// label.trackingNumber, label.labelUrl (print this), label.amount, …
```

EasyPost connects your existing USPS/UPS/FedEx/etc. carrier accounts, so the
shop ships with whatever it already uses. Use a test API key for development.

## Health

Covered by `@absolutejs/commerce/health` (`commerce_shipping`). The provider is named `easypost`, so it's judged by itself. EasyPost's errors are marked in place with `commerceFailure`, so `instanceof` and the SDK's `statusCode` and `code` stay as they were:

- A refused API key is `credentials`; a 402 (the account's balance ran out) is `allowance`. Both fail at once.
- `busy`, `timeout`, and `down` for EasyPost unreachable or failing.

A shipment where every carrier failed throws an `EasyPostRatesError` that carries each carrier's reason, instead of looking like "no rates". A shipment with no rates and no reasons is still an empty list. `inspectLabel` answers `unavailable` with a `failure` and `reason` when it can't ask EasyPost.

## License

Apache-2.0.

## Reconciliation

Save the shipmentId and chosen rate ID returned by `rates` before buying. This beta rejects an unavailable rate and checks for an existing label first. Use `inspectLabel({shipmentId,rateId})` after a timeout. Only a matched result has a reusable label. Unconfirmed, conflicting and unavailable responses require review. Never call `buyCheapestLabel` as a retry because it creates a new shipment. Serialize purchases in the host to prevent concurrent buys.
