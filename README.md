# AbsoluteJS Commerce Adapters

Provider adapters for [`@absolutejs/commerce`](https://github.com/absolutejs/commerce).

## Packages

- `@absolutejs/commerce-stripe` — payments + checkout (Stripe)
- [`@absolutejs/commerce-micamp`](micamp) — embedded payments and recurring schedules (beta)
- `@absolutejs/commerce-nmi` — NMI v5 payments, reports, invoices and webhook verification with a Fort Point preset
- `@absolutejs/commerce-easypost` — shipping rates + labels (EasyPost)
- `@absolutejs/commerce-resend` — transactional email (Resend)
- `@absolutejs/commerce-customcat` — print-on-demand fulfillment (CustomCat)
- `@absolutejs/commerce-machines` — machine registry, stitch codecs, send-to-machine transports
- `@absolutejs/machines-bridge` — shop-LAN bridge agent (CLI) for the transports above

Each adapter is an independently versioned npm package (Apache-2.0). This
repository is the source monorepo.

## Installation

Install the core contracts and only the provider packages your storefront needs:

```sh
bun add @absolutejs/commerce @absolutejs/commerce-stripe @absolutejs/commerce-easypost
```

Stripe handles payment and checkout evidence, EasyPost handles rates and labels, Resend handles lifecycle email, and CustomCat handles print-on-demand fulfillment. Each adapter README documents credentials, supported operations, webhook handling, idempotency, and production readiness.

### Offline Doctor checks

CustomCat, Dubow, EasyPost, NMI and Stripe ship a contract 1 provider at
`./diagnostics`. Run `bunx @absolutejs/doctor@latest --all` from a consuming
project. Doctor 0.146.0 and later also retain host wiring checks through
`absolutejs.doctorHostChecks`. These providers inspect literal configuration
and method calls without loading the app or contacting gateways. Dynamic
options can require runtime validation. Health checks remain separate.

Each adapter owns its rules in `diagnostics.ts`. The workspace bundles
the scanner into the optional subpath and includes its license notices.
Run `bun run check:package` inside an adapter to exercise its built export.
