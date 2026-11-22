**Stripe is back on SDK 22.3.0 and API version `2026-06-24.dahlia`, and checkout again fixes the payment method to cards. Stripe 23 is deferred to its own migration.** This reverses `b3fe52f` (whose title says 32.6.0; it installed 23.2.0) and supersedes what [2026-11-22-dependency-upgrade.md](2026-11-22-dependency-upgrade.md) says about Stripe. Every other upgrade on the branch stays.

## Why

Stripe 23 changes the payment itself, so it cannot ship as part of a dependency pass (rule 3 in `AGENTS.md`).

- API version `2026-09-30.endive` removes `payment_method_types` when creating a Checkout Session. `b3fe52f` replaced it with `allowed_payment_method_types: ['card']`. Stripe describes that field as a filter on the dynamically eligible methods, not an explicit list, so what a payer is offered would also depend on Stripe Dashboard settings.
- The API version pin moved on every call: checkout, wallet top-up, Connect onboarding and payout transfers.

## What changed

- `stripe` `^22.3.0`, locked at 22.3.0. In the lockfile only `apps/api` and `node_modules/stripe` differ.
- `payments.routes.ts` and `payouts.routes.ts` are identical to the pre-upgrade commit `08364b3`. `webhooks.routes.ts` differs from it only by the TypeScript 7 import form for the email service. The wallet, ledger, payout, refund and webhook logic was not touched.

## Evidence

The compiled API was run against a fresh local database, with every request to `api.stripe.com` recorded and answered by a local mock; any other request through Node's `https` module was refused. 32 steps, 15 Stripe requests: new, reused, replaced, expired, in-flight and refused checkouts; unsigned, wrongly signed, mismatched, settled and replayed webhooks; a partial refund; payout onboarding, transfer and repeat; wallet top-up; Stripe switched off; wallet frozen. Responses, request bodies, API versions, idempotency keys, database state and ledger lines were compared.

| Compared with `08364b3` | Result |
|---|---|
| Branch with Stripe 23.2.0 | All 6 checkout creations sent `allowed_payment_method_types`; all 15 requests carried `2026-11-18.endive`; one signature-error message differed in whitespace; nothing else |
| Branch after the rollback | Byte-identical |

After the rollback: API typecheck and build pass; API security 128, intelligence 31, web 275 and integration 273 of 273 on a fresh database.

No request reached Stripe. The mock proves what OIANO sends and how it treats the answers, not what Stripe does with them.

## Future migration: Stripe 23

Not scheduled. Its own branch, with nothing else in it, and an owner decision before it merges.

1. Decide how "cards only" is guaranteed without `payment_method_types`: `allowed_payment_method_types` with the Dashboard settings recorded and checked, a payment method configuration, or another mechanism Stripe documents. Card wallets such as Apple Pay and Google Pay need an explicit answer.
2. Read the 23.0.0 breaking changes that touch this code. Incomplete responses now raise `StripeConnectionError` instead of `StripeAPIError`, which matters for payout transfers whose outcome is unknown. The Checkout Session status type now also allows values the SDK does not list, so decide what `planCheckout` does with one. `constructEvent` with tolerance 0 now disables the timestamp check; OIANO passes none.
3. Check that the webhook endpoint's API version in the Stripe Dashboard agrees with the pin.
4. Test against a Stripe sandbox, not a mock: card, declined card, 3-D Secure, expired and replaced sessions, refunds, wallet top-up, Connect onboarding and transfer, signed webhook delivery and replay. Confirm on the hosted page that only the intended methods are offered.
5. Compare the recorded requests with this release and explain every difference. Plan the rollback before enabling it.
