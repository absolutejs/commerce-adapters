# @absolutejs/commerce-square

Square Terminal as a `TerminalProvider` for
[`@absolutejs/commerce`](https://www.npmjs.com/package/@absolutejs/commerce).

Online checkout and the counter are different shapes. Online, the browser goes
to the provider and comes back. At the counter, the customer taps a card on a
piece of hardware the shop owns, and the till waits for it. This adapter is
that second shape: list the paired Terminals, send an amount to one, watch the
checkout, cancel it, and verify the webhook Square sends when it changes.

```ts
import { createSquareTerminal } from "@absolutejs/commerce-square";

const terminal = createSquareTerminal({
  accessToken: process.env.SQUARE_ACCESS_TOKEN ?? "",
  environment: "sandbox",
  webhookSignatureKey: process.env.SQUARE_WEBHOOK_SIGNATURE_KEY,
  webhookUrl: "https://yourshop.com/api/square/webhook",
});

const devices = await terminal.listDevices();
const checkout = await terminal.startCheckout({
  amountCents: 4500,
  deviceId: devices[0].id,
  idempotencyKey: saleId,
  reference: "walk-in-88",
});
// …the customer taps; Square posts terminal.checkout.updated
const { checkout: done } = await terminal.verifyWebhook(body, signature);
```

- **Money is integer cents**, like everywhere else in commerce.
- **No SDK.** Four REST calls and an HMAC; `fetchImpl` is injectable, so the
  whole flow is testable without a network.
- **Webhooks are refused, not trusted, without a signature key.** Square signs
  the notification URL followed by the raw body — both must match.
- **A cancel with a reason** (timed out, buyer walked away) reads as `failed`
  rather than `canceled`, because those are different things to a shop.

Pairing a Terminal happens on the device itself. The access token needs
`PAYMENTS_WRITE`, `DEVICE_CREDENTIAL_MANAGEMENT` and `DEVICES_READ`.

## Taking a card online

`createSquarePayments` is a `PaymentProvider`. Square has no checkout session
that your own page can drive, so the session lives with you: give it a
`SquareCheckoutStore` (one table) and it does the rest.

```ts
const payments = createSquarePayments({
  accessToken,
  locationId: process.env.SQUARE_LOCATION_ID!,
  store, // create, read, readByOrder, and a compare-and-set update
  taxRule: (line, place) =>
    place.state === "NJ" && line.taxCode !== CLOTHING
      ? { name: "NJ sales tax", percent: 6.625 }
      : null,
});

const { id } = await payments.createCheckout({ ...order, uiMode: "elements" });
await payments.priceCheckout(id, address); // Square adds it up
await payments.payCheckout(id, { address, email, sourceId }); // charged once
```

`sourceId` is the one-time token from Square's Web Payments SDK in the browser;
card numbers never reach your server. A refusal the buyer can act on is a
`SquarePaymentError` whose message is written for them.

- **Your store's `update` must be one atomic step.** It is what stops two
  clicks from charging twice.
- **Square does not work out sales tax for API orders.** `taxRule` is your
  answer; leave it out and nothing is taxed.
- **When Square's answer is lost mid-charge**, the order is looked up before
  anything else is tried. If that fails too, it stays locked for two minutes.
- `uiMode: "hosted"` makes a Square payment link instead. Subscriptions are
  not supported.

## Connecting a seller's own Square account (OAuth)

Square tells platforms not to ask a seller for a personal access token. Have
them press Connect instead:

```ts
import {
  createSquareOAuth,
  createSquareTerminal,
  newOAuthState,
  refreshingAccessToken,
  SQUARE_SCOPES,
} from "@absolutejs/commerce-square";

const oauth = createSquareOAuth({
  applicationId: process.env.SQUARE_APPLICATION_ID!,
  applicationSecret: process.env.SQUARE_APPLICATION_SECRET!,
});

// 1. Send the seller to Square (keep `state` in a cookie and check it on return).
const url = oauth.authorizeUrl({
  redirectUri: "https://yourshop.com/api/square/oauth/callback",
  scopes: [...SQUARE_SCOPES.terminal, ...SQUARE_SCOPES.merchant],
  state: newOAuthState(),
});

// 2. On the way back, swap the code. The refresh token is the one to keep.
const { refreshToken, merchantId } = await oauth.exchangeCode({
  code,
  redirectUri,
});

// 3. Run the terminal on it. Access tokens are minted in memory and renewed
//    every six days; the code-flow refresh token itself never rotates.
const terminal = createSquareTerminal({
  accessToken: refreshingAccessToken({ oauth, refreshToken }),
});
```

`oauth.locations(accessToken)` lists the seller's locations, and
`oauth.revoke({ merchantId })` disconnects them.

## Health

Covered by `@absolutejs/commerce/health`, which records the providers commerce is handed (`commerce_payments`, `commerce_checkout`, `commerce_webhooks`, `commerce_terminal`). The payments provider is named `square` and the terminal's `id` is `square`, so each is judged by itself. Every failure is a `SquareRequestError` (or a `SquarePaymentError` for a refused card) with Square's `status`, `code`, `category` and `commerceFailure`:

- A declined card (`PAYMENT_METHOD_ERROR`) is `declined`: Square working, not failing.
- A refused, expired or revoked token, or missing scopes, is `credentials` and fails at once.
- `busy` for rate limits, `timeout`, and `down` for Square unreachable or failing.
- An answer that isn't JSON is `invalid`, never an empty success.
- A webhook with no signing key or URL configured is `credentials` (a setup problem, not a forged request).

OAuth calls time out after 30 seconds and keep Square's status, so a seller who disconnected reads as `credentials`.

## License

Apache-2.0
