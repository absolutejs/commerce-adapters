# `@absolutejs/commerce-customcat`

CustomCat print-on-demand fulfillment adapter for
[`@absolutejs/commerce`](https://github.com/absolutejs/commerce).

```ts
import { createCustomCatFulfillment } from "@absolutejs/commerce-customcat";

const fulfillment = createCustomCatFulfillment({
  apiKey: process.env.CUSTOMCAT_API_KEY!,
  sandbox: true,
});

await fulfillment.submitOrder({
  externalOrderId: "ORDER-1001",
  recipient,
  lines,
  shippingMethod: "Economy",
});
```

Use `createCustomCatCatalog()` for normalized catalog browsing, live SKU
availability, and read-only fulfillment cost preflight. Preflight refreshes the
selected SKUs and shipping cost, includes CustomCat's documented back-print
adjustment, and returns item/shipping/adjustment totals. It does not reserve
inventory or price; refresh it immediately before creating spend authority.
The same provider exposes paginated free-text catalog search and destination-
aware shipping-method discovery. CustomCat does not expose server-side catalog
search, so a search walks its paginated catalog before returning normalized
matches; ordinary browsing remains a single provider page request.
Set `categories: "all"` to discover CustomCat's category/subcategory taxonomy
and traverse every returned category with opaque cursors instead of hardcoding
its current category list.

The adapter uses CustomCat's external-design workflow: every line supplies an
exact `catalog_sku` plus a public PNG/JPG artwork URL. Front and back artwork
are supported. Set `sandbox: true` until the account is ready to create paid
production orders.

API keys are merchant scoped. Multi-tenant platforms should resolve the key
from their secret store per fulfillment account; never persist keys in catalog
or fulfillment settings JSON.

Catalog synchronization preserves closeouts with no orderable SKUs as archived products with zero variants. Supplier color hex values and retail prices are retained when present; no SKU, price, stock, or decoration calibration is fabricated.

`getProductInventory(externalId)` returns stock for every SKU of one product in
one request. Use it with commerce's `refreshCatalogInventory` for efficient,
bounded background refreshes. `getInventory(skus)` remains available for targeted
SKU lookups. Missing stock fields are not converted into positive observations;
stock results include the time the API response was received. HTTP requests have
a configurable `timeoutMs` (30 seconds by default).

### Complete inventory refresh

`getCatalogInventory()` reads a fresh, paginated catalog snapshot. Unlike product-detail lookups, this includes discontinued variants with explicit zero stock. Unknown stock remains unknown. Commerce 0.40.1-beta.56 or later uses this snapshot once per refresh; earlier runners keep their existing per-product behavior.

## Reconciliation

Use `getOrderByExternalId` with the exact merchant order ID after a timeout. Status reads require the merchant ID and status in the response. Partial shipment stays open. Submission now requires the provider to echo the merchant ID. Keep an unconfirmed order quarantined for review. Never switch IDs to retry an uncertain write.

## Health

Covered by `@absolutejs/commerce/health`: the fulfillment provider's `id` (`customcat`) and the catalog's `provider` name it, so it is judged by itself under `commerce_fulfillment`, `commerce_catalog` and `commerce_inventory`. Every failure is a `CustomCatRequestError` with the HTTP `status` and `commerceFailure`:

- A refused API key, including one CustomCat reports inside a 200, is `credentials` and fails at once.
- `busy`, `timeout`, and `down` for CustomCat unreachable or failing.
- A 200 that isn't JSON (a proxy or error page) is `invalid`, never an answer.

CustomCat doesn't sign its webhooks, so `parseWebhook` treats a delivery as a prompt: it reads the order back from CustomCat and reports what CustomCat says now. A forged request can't mark an order shipped. A cancel answer without the order's status is confirmed the same way. A failed category load is retried on the next call, not kept.
