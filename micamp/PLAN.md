# MiCamp implementation and verification plan

## Built locally

| Area | Implementation | Remaining proof |
| --- | --- | --- |
| Commerce | Optional embedded and elements modes, hosted default, mode-aware checkout digest, live owner-bound recovery, schedule contracts | Verify an enabled sandbox installation in a host application |
| Card entry | Hosted Fields, embedded form, hosted URL, domain and return checks, 3DS configuration | Real token, issuer challenge, expiry, cancel and retry |
| Payments | Server quote, local discount, signed hints, independent transaction lookup, exact capture checks | Confirm currency, external reference uniqueness, event shapes and final settlement semantics |
| Operations | Saved-card sale and authorization, capture, refund readback and persistent claim journal | Confirm token and card-on-file flags, partial captures, reversal codes and multiple refunds |
| Membership | Hosted vault card, consent-bound enrollment, bounded schedules, listing, retrieval, price and name updates | Prove cancellation, failure recovery and a unique transaction-to-cycle link before automated access |
| Aftercare | Chargeback reads, case-specific evidence staging and submission | Verify attachment field, status and due date mapping and evidence reconciliation |
| Additional services | Hosted ACH, restricted ACH projection and paged batch and payout reads | Confirm bank settlement and return behavior before connecting accounting or fulfillment |

## Local verification

Run `bun run check:package` in commerce. In commerce-adapters run `bun install --frozen-lockfile`, `bun run typecheck`, `bun run test` and `bun run build`. The adapter's own checks run with `cd micamp && bun run check:package`.

The local tests exercise mocked provider responses, SQLite, PostgreSQL through PGlite, and Commerce's existing fulfillment and recovery gates. A separate Chrome check using the public SDK with a synthetic token mounted five iframe elements and removed them on teardown. No customer data, card submission or real authorization was involved.

## Sandbox sequence

1. Obtain a sandbox DBA, terminal, endpoint secret and credentials from the merchant account. Confirm enabled products. Set MICAMP_ORIGIN to the exact HTTPS origin, MICAMP_API_KEY, MICAMP_WEBHOOK_SECRET, MICAMP_DBA_ID and MICAMP_TERMINAL_ID. Set MICAMP_GATEWAY_KEY if separate. Keep secrets in the host secret store. Run `bun run sandbox` inside micamp to create three test launches without submitting a charge.
2. In an isolated test storefront use provider-issued test cards and verify each checkout mode. Confirm cross-origin fields, no raw card data reaching the host, issuer challenges, expiry, failure, repeated submission, address binding and modified browser totals. Verify that replays produce one order and one fulfillment job.
3. Check event signatures using real raw samples and replay out-of-order updates. Test missing events, incomplete pages, altered amounts and recovery. Confirm that a batched capture represents final funds before enabling recovery. Test partial and full refunds, declines, timeouts and two simultaneous workers.
4. Enroll a test customer, validate first-charge timing, reconcile two cycles, change price, test failed payments and verify cancellation. Do not grant access from a schedule or a renewal hint. Confirm a provider-owned cycle identifier, then implement verified membership projection and duplicate prevention against those samples.
5. Use a test case for evidence upload and submit only on explicit operator action. Validate ACH returns and reconcile reporting totals with dashboard exports. Record sanitized findings and remove answered questions from the provider email draft.

## Release

Keep production disabled through sandbox and PCI review. Confirm evidence of the processor's current PCI validation, applicability to the chosen integration, script protections and acquirer acceptance. Review migrations, access policies, retention and incident handling. Keep Stripe as the incumbent for plans requiring tax calculation, automatic proration, scheduled changes, guarded renewals or unsupported payment methods.

Release the compatible core before the adapter. Rebuild both packages from the release source. Apply normal release checks and artifact signing where supported. Enable one reviewed installation, compare each event with provider records and expand only after the results match.

For rollback disable new checkout and enrollment, continue verified reconciliation and refund processing, and retain the journal. Disabling Commerce does not stop provider-owned schedules. Inventory and cancel or transfer active schedules with MiCamp before switching billing providers.
