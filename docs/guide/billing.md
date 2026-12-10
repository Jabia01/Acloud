# Billing, plans and quota (Paystack)

This guide explains how Acloud charges for storage, how a payment turns into a storage
quota, and what must be set up in Paystack before payments can be accepted. Everything
here comes from the code. Paths are relative to the repository root.

Historical detail: [docs/PAYSTACK_SETUP.md](../PAYSTACK_SETUP.md) records the staging
setup steps and the owner-approved price catalogue as they were prepared in October 2026.
This guide replaces it as the reference. Where they disagree, trust the code.

## At a glance

| Topic | Where it lives |
| --- | --- |
| HTTP endpoints | `apps/api/src/billing/controller.ts` |
| Checkout, cancel, plan change, webhook, reconciliation | `apps/api/src/billing/service.ts` |
| Paystack HTTP client and signature check | `apps/api/src/billing/provider.ts` |
| Quota computation, period rollover, grace expiry | `apps/api/src/billing/entitlement.ts` |
| Whether checkout is enabled | `apps/api/src/billing/configuration.ts` |
| Unpaid-storage cost estimate | `apps/api/src/billing/storage-cost.ts` |
| Display prices (web) | `apps/web/lib/approved-prices.ts`, `apps/web/lib/billing.ts` |
| Billing UI | `apps/web/components/billing.tsx`, pages under `apps/web/app/(control)/billing` and `apps/web/app/pricing` |
| Web proxy | `apps/web/app/api/billing/[...segments]/route.ts` |
| Schema | `apps/api/migrations/007_billing.sql`, `017_storage_32gb.sql`, `018_deferred_downgrades.sql` |
| Background reconciliation | `BILLING_RECONCILE` job in `apps/api/src/hardening/operations.ts` |
| Owner-only TEST payment window | `infrastructure/railway/owner-payment-test.cjs` |
| Paystack TEST plan setup script | `scripts/paystack-test-plans.mjs` |

Key design points:

- The iOS app has no payment code (AGENTS.md rule 17). Purchases happen only on the website.
- Payment state is never trusted from the browser. The success page after Paystack does
  not grant anything. Quota only changes after the API verifies the transaction with
  Paystack's server API (`verifyTransaction`) and checks the amount, currency, customer,
  reference and environment.
- The first billing period is a one-off card charge for the exact price. A recurring
  Paystack subscription is only created afterwards, by the reconciliation worker, using the
  reusable card authorization from that verified payment.
- A failed or cancelled subscription never deletes customer files. The account falls back
  to the 5 GB free quota; files above that are kept, and new uploads pause.

## Plans and prices

### Plan catalogue (database)

`billing_plans` holds the storage tiers. Quotas are decimal bytes (1 GB = 1,000,000,000
bytes). A trigger (`prevent_plan_quota_rewrite` in 007) makes `code` and `quota_bytes`
immutable once inserted.

| Code | Display name | Quota bytes | Plan id | Added by |
| --- | --- | ---: | --- | --- |
| `FREE_5` | 5 GB Free | 5,000,000,000 | `70000000-...-000000000001` | 007 |
| `STANDARD_32` | 32 GB | 32,000,000,000 | `70000000-...-000000000008` | 017 |
| `STANDARD_64` | 64 GB | 64,000,000,000 | `...0002` | 007 |
| `STANDARD_128` | 128 GB | 128,000,000,000 | `...0003` | 007 |
| `STANDARD_256` | 256 GB | 256,000,000,000 | `...0004` | 007 |
| `STANDARD_512` | 512 GB | 512,000,000,000 | `...0005` | 007 |
| `STANDARD_1TB` | 1 TB | 1,000,000,000,000 | `...0006` | 007 |
| `STANDARD_2TB` | 2 TB | 2,000,000,000,000 | `...0007` | 007 |

Migration 017 only adds the 32 GB tier. It creates no price and changes no existing
customer.

### Prices (database)

`billing_prices` holds the chargeable prices. Each row has a plan, an interval (`MONTHLY`
or `ANNUAL`), a currency, `amount_minor` (kobo for NGN), the Paystack plan code
(`provider_plan_code`), an environment (`TEST` or `LIVE`), an `active` flag (default
**false**), and an `effective_at` / `ends_at` window.

- Price rows are immutable. The `prevent_price_rewrite` trigger rejects any change to plan,
  interval, currency, amount, plan code or environment. To change a price, insert a new row
  and end or deactivate the old one.
- No migration inserts any price rows. Prices must be inserted by an operator (the
  integration test `apps/api/test/billing.integration.ts` inserts its own generated rows).
- Checkout requires exactly one active, currently effective price for the chosen plan,
  interval and environment. Zero or two matches fail with "Pricing unavailable".
- The environment used is `LIVE` when `NODE_ENV=production` and `APP_ENV` is not
  `staging`; otherwise `TEST` (`service.ts` `plans()` and `checkout()`,
  `configuration.ts`).

### Display catalogue (web)

`apps/web/lib/approved-prices.ts` holds the owner-approved NGN catalogue of 19 October 2026,
in whole naira:

| Plan | Monthly (NGN) | Annual (NGN) |
| --- | ---: | ---: |
| 5 GB Free | 0 | 0 |
| 32 GB | 599 | 5,990 |
| 64 GB | 999 | 9,990 |
| 128 GB | 1,999 | 19,990 |
| 256 GB | 3,499 | 34,990 |
| 512 GB | 6,499 | 64,990 |
| 1 TB | 10,999 | 109,990 |
| 2 TB | 21,999 | 219,990 |

Annual is ten times monthly. These figures are for display only. `displayPlans()` and
`planPrice()` in `apps/web/lib/billing.ts` merge them with the server's `/billing/plans`
response. The checkout button is only enabled when the server has exactly one configured
price for that interval **and** its amount and currency equal the display price. A plan with
no server price is shown as "coming soon".

## Configuration and when checkout is enabled

`paymentConfiguration()` in `apps/api/src/billing/configuration.ts` decides whether checkout
is enabled. All of the following must hold:

1. `BILLING_ENABLED=true`.
2. `PAYSTACK_SECRET_KEY` starts with `sk_live_` in LIVE mode or `sk_test_` in TEST mode.
3. `PAYSTACK_ENVIRONMENT` is unset or equals the derived environment.
4. Either the owner payment test window is active, or both of these are true:
   `OWNER_DEVICE_TEST_ENABLED` is not `true`, and (on staging) `BETA_ENABLED=true` and
   `BETA_ALLOW_PAYMENTS=true`.

`BillingService.status()` then applies extra runtime gates:

- With the owner payment test configured, the `checkout` and `worker_billing` beta switches
  must be open (not blocked).
- With `BETA_ENABLED=true`, the `checkout` switch must be open and the `PAYMENTS` admission
  must be accepted (all mandatory beta gates plus `PAYSTACK`, `APPROVED_PRICES`,
  `BILLING_REVIEW`, `WEBHOOK`, `BILLING_WORKER`, `PAYMENT_SUPPORT` recorded as PASS; see
  `apps/api/src/beta/admission.ts`).

API start-up (`apps/api/src/hardening/config.ts`) also refuses to boot in staging or
production when `BILLING_ENABLED=true` and the key or `PAYSTACK_ENVIRONMENT` does not match
the mode (`LIVE`/`sk_live_` for production, `TEST`/`sk_test_` for staging).

The beta request guard (`apps/api/src/beta/module.ts`) adds route-level blocks:

- In staging with beta mode off, `POST /billing/checkout`, `/billing/plan-change` and
  `/billing/plan-change/undo` are forbidden unless the owner payment test window is active.
- In beta mode, the same routes need the `checkout` switch open, `BETA_ALLOW_PAYMENTS=true`
  and the `PAYMENTS` admission.

### Environment variables

| Variable | Used by | Meaning |
| --- | --- | --- |
| `BILLING_ENABLED` | API, worker | Master switch. Default `false`. |
| `PAYSTACK_SECRET_KEY` | API, worker | Paystack secret key. Also used to verify webhook signatures; there is no separate webhook secret. Never put it in the web app or iOS app. |
| `PAYSTACK_ENVIRONMENT` | API, worker | `TEST` or `LIVE`; must match the derived mode. |
| `WEB_ORIGIN` | API | Used to build the Paystack `callback_url` (`<WEB_ORIGIN>/billing/success`). Must be HTTPS in production. |
| `STORAGE_ESTIMATE_USD_PER_TB_MONTH` | API | Cost estimate rate, default `6.95`. |
| `UNPAID_STORAGE_BUDGET_USD_MONTH` | API | Budget for unpaid storage, default `50`. |
| `OWNER_PAYMENT_TEST_*` | API, worker | Owner-only TEST window; see below. |
| `MOCK_BILLING_ENABLED` | API, web | Must be `false` in staging/production (start-up refuses otherwise). Not read anywhere else in the code. |

## Data model

All tables are in `apps/api/migrations/007_billing.sql` unless noted.

| Table | Purpose |
| --- | --- |
| `billing_plans` | Storage tiers (above). |
| `billing_prices` | Immutable price versions per plan, interval and environment. |
| `billing_customers` | One Paystack customer code per user. |
| `billing_checkouts` | Each checkout attempt: price, request key, Paystack reference `backup-<uuid>`, generation, status `PENDING` → `READY` → `VERIFIED` or `FAILED`, authorization URL, 1 hour expiry. A partial unique index allows only one `PENDING`/`READY` checkout per user. |
| `subscriptions` | One row per user: plan, price, status, interval, current period, `cancel_at_period_end`, `grace_period_end`, `last_paid_at`, `generation`, Paystack subscription code, scheduled plan change fields, `provision_state` (`PENDING`/`READY`/`AMBIGUOUS`). 018 adds `scheduled_prepaid`. |
| `entitlements` | One row per user: current plan, `quota_bytes`, `source` (`FREE` or `SUBSCRIPTION`). A trigger gives every new user the free plan. |
| `manual_entitlements` | Staff override quota with optional expiry and reason. 007 copied old development quotas here as `LEGACY_DEVELOPMENT_QUOTA`. |
| `billing_transactions` | Immutable record of each verified payment (`SUCCESS` or `FAILED`). Unique on (reference, status) and (provider transaction id, status). |
| `billing_webhook_events` | Processed webhook fingerprints, for idempotency. |
| `billing_audit` | Immutable billing audit trail, unique on (user, action, correlation id). Mirrored into `security_audit` by migration 010. |
| `billing_provider_jobs` | Outbox of Paystack subscriptions that must be disabled. |
| `development_entitlements` | (Older table, from upload work.) The live usage ledger: `quota_bytes` (mirror of the effective quota), `protected_bytes`, `reserved_bytes`. 007 dropped its "usage <= quota" check so an account can stay over quota after a downgrade. |

Subscription statuses: `ACTIVE`, `PAST_DUE`, `GRACE_PERIOD`, `CANCEL_AT_PERIOD_END`,
`CANCELED`, `EXPIRED`.

## API endpoints

From `apps/api/src/billing/controller.ts`:

| Method and path | Auth | Purpose |
| --- | --- | --- |
| `GET /billing/status` | none | Provider, environment, `checkoutEnabled`, message. |
| `GET /billing/plans` | none | Active plans with currently effective prices for the current environment. |
| `GET /billing/subscription` | session | Current entitlement plus subscription summary. |
| `GET /billing/history` | session | Paged transactions (`limit`, `cursor`). |
| `POST /billing/checkout` | session, rate limit, `Idempotency-Key` | Start a payment. Body `{planCode, interval}`. |
| `POST /billing/cancel` | session, rate limit, `Idempotency-Key` | Cancel renewal at period end. Body `{}`. |
| `POST /billing/plan-change` | session, rate limit, `Idempotency-Key` | Schedule a downgrade. Body `{planCode, interval}`. |
| `POST /billing/plan-change/undo` | session, rate limit, `Idempotency-Key` | Remove a scheduled downgrade. Body `{}`. |
| `POST /billing/webhooks/paystack` | Paystack signature | Webhook receiver. |
| `GET /internal/billing` | staff, `admins` permission | Metrics, plan distribution, revenue, MRR/ARR estimates, storage cost estimate. |
| `GET /internal/billing/accounts?state=` | staff, `admins` | Accounts in `PAST_DUE`, `GRACE_PERIOD` or `OVER_QUOTA`. |
| `GET /internal/billing/users/:id` | staff, `admins` | One account's entitlement, subscription, customer code, last 20 transactions. |
| `POST /internal/billing/users/:id/reconcile` | staff, `admins`, `Idempotency-Key`, reason | Run reconciliation for one account now. |

`BillingRateLimit` allows 10 billing mutations per user per minute. It is an in-memory
map in each API process, so it is not shared across instances.

The web app reaches these through `apps/web/app/api/billing/[...segments]/route.ts`, which
only forwards the paths allowed by `billingRoute()` in `apps/web/lib/billing.ts`, requires
same-origin JSON for POSTs, requires a UUIDv4 `Idempotency-Key`, caps bodies at 2 KB, maps
upstream errors to fixed messages, and only returns a checkout URL that is
`https://checkout.paystack.com/...` (`safePaymentUrl`). The webhook is not proxied by the
web app; Paystack calls the API directly.

## Checkout flow

`BillingService.checkout()`:

1. Refuses if checkout is not enabled. Validates the body (`planCode`, `interval` only) and
   that the idempotency key is a UUID.
2. In one transaction, locks the user row, rechecks that the session is live and the account
   is `ACTIVE` with `privacy_state='ACTIVE'`, runs the owner-test access check (if
   configured), and runs `EntitlementService.lock()` (which also applies any period rollover).
3. Replays: if a checkout already exists for this user and key, the same plan/interval must
   be requested; a still-valid `READY` checkout returns its URL again; anything else is a
   conflict.
4. Finds exactly one active price (not for `FREE_5`) and calls
   `provider.validatePrice()`, which fetches the Paystack plan and checks plan code, not
   deleted or archived, amount, currency, interval (`monthly`/`annually`) and domain
   (`test`/`live`) all match.
5. Refuses if another checkout is pending, if a plan change is already scheduled, or if the
   new plan is smaller than the current subscribed plan ("Use Schedule downgrade. No payment
   is needed today.").
6. Creates or reuses the Paystack customer. `createCustomer()` looks up the customer by
   email but only reuses it if its `metadata.account_id` equals the user id; otherwise it
   creates one with that metadata.
7. Inserts a `PENDING` checkout with reference `backup-<uuid>` and the next generation
   number, and audits `CHECKOUT_REQUESTED`.
8. Outside the transaction, calls Paystack `POST /transaction/initialize` with the email,
   exact amount, currency, reference, `callback_url=<WEB_ORIGIN>/billing/success` and
   `channels: ['card']`. The returned reference must match and the URL must be a Paystack
   checkout URL.
9. Marks the checkout `READY` with the URL and audits `CHECKOUT_INITIALIZED`.

The browser is then sent to Paystack. After payment, Paystack redirects to
`/billing/success`, which only says verification is in progress
(`apps/web/components/billing.tsx`). Quota changes only when the webhook or reconciliation
settles the payment.

Paystack HTTP calls use `https://api.paystack.co`, an 8 second timeout, no redirects, and
turn any failure into a generic 503 (`provider.ts` `request()`).

## Webhook verification and idempotency

`BillingService.webhook()`:

1. Rejects bodies over 256 KB or with an invalid signature. `validateWebhookSignature()`
   computes HMAC-SHA512 of the raw request body with `PAYSTACK_SECRET_KEY` and compares it to
   the `x-paystack-signature` header in constant time. The API is created with
   `rawBody: true` (`apps/api/src/main.ts`) so the exact bytes are available. If checkout is
   not enabled, the key lookup throws and every webhook is rejected as invalid.
2. Parses JSON and requires `event` and `data`.
3. Computes `event_key = <event>:<sha256 of raw body>`. If that key is already in
   `billing_webhook_events`, returns `{received:true}` without doing anything.
4. Dispatches:
   - `charge.success`: `settle(reference, undefined, expectSuccess=true)`.
   - `invoice.update` with a transaction reference and subscription code: `settle(reference,
     subscriptionCode, true)`.
   - `invoice.payment_failed`, `subscription.disable`, `subscription.not_renew`: re-fetches
     the subscription from Paystack, checks it belongs to the stored customer and plan, then
     marks `PAST_DUE`/`GRACE_PERIOD` (payment failed, only if newer than the last payment) or
     `CANCEL_AT_PERIOD_END`/`CANCELED` (provider says non-renewing, complete or cancelled).
   - Anything else is ignored.
5. Records the event as `PROCESSED` or `IGNORED`. The record is written after processing,
   so an exception (for example Paystack unavailable) returns an error and Paystack will
   retry.

The event payload itself is never trusted for amounts. `settle()` always re-fetches the
transaction from `GET /transaction/verify/:reference`.

Idempotency is layered:

| Layer | Mechanism |
| --- | --- |
| Same webhook delivered twice | `billing_webhook_events.event_key` |
| Same payment settled twice (webhook plus reconciliation) | `settle()` returns early if a `billing_transactions` row exists for that reference or transaction id with the same outcome; unique constraints back this up |
| Same audit transition twice | unique `(user_id, action, correlation_id)` on `billing_audit` with `ON CONFLICT DO NOTHING` |
| Repeated client request | `Idempotency-Key` stored as `billing_checkouts.request_key`, or as the audit correlation id for cancel and plan changes |
| Out-of-order payments | `settle()` ignores a payment older than `last_paid_at` or from an older checkout generation (`STALE_PAYMENT_RETAINED`) |

### What settle() checks and does

`settle(reference, subscriptionCode?, expectSuccess)`:

- Reference must match `^[-.A-Za-z0-9=]{1,150}$`.
- Finds the owning user from `billing_checkouts.provider_reference`, or from the
  subscription code. Unknown references are ignored. While the owner payment test is
  configured, any other account is ignored.
- Checks the verified transaction: same reference, real id, customer code equals the stored
  customer, currency and amount equal the price, `domain` equals the price environment, and
  a successful payment's `paid_at` is not in the future.
- Only `success`, `failed` and `abandoned` are final; anything else is retried later.
- Inserts the immutable `billing_transactions` row.
- If the account is being deleted (`privacy_state` not `ACTIVE`), records
  `DELETION_PAYMENT_REVIEW` and changes nothing else.
- Marks the checkout `VERIFIED` or `FAILED` and audits `PAYMENT_VERIFIED` or
  `PAYMENT_FAILED`.
- For a renewal on a subscription already set to cancel, records `CANCELED_RENEWAL_REVIEW`
  and changes nothing (manual review).
- Otherwise activates, upgrades or renews (next section).

A renewal `charge.success` webhook alone carries no subscription code and its reference is
not in `billing_checkouts`, so it is ignored. Renewals are applied via `invoice.update` or by
reconciliation, which reads the subscription's invoices from Paystack.

## Entitlement computation

`EntitlementService.lock(client, userId)` in `apps/api/src/billing/entitlement.ts` is the
single place the effective quota is computed. Callers must lock the `users` row first; all
payment, quota and upload operations use that order.

On every call it:

1. Locks the subscription row. If the current period has ended:
   - If a prepaid scheduled change is due (`scheduled_prepaid` not false), applies it: new
     plan and quota, new period, grace end = period end + 7 days, status `ACTIVE`, audit
     `DOWNGRADE_EFFECTIVE`.
   - Else if `cancel_at_period_end`, or the grace period has also ended: if the entitlement
     source is still `SUBSCRIPTION`, sets status `CANCELED` or `EXPIRED`, resets the
     entitlement to `FREE_5` (5 GB), audits `CANCELLATION_EFFECTIVE` or `GRACE_EXPIRED`.
   - Else sets status `GRACE_PERIOD` (audit `GRACE_STARTED`). The paid quota stays during
     grace.
2. Reads the entitlement and any manual override. A manual override without expiry, or not
   yet expired, wins and the source is reported as `MANUAL_ADMIN`. An expired override is
   audited once as `MANUAL_OVERRIDE_EXPIRED`.
3. Writes the effective quota into `development_entitlements.quota_bytes` and reads usage.
4. If a deferred (unpaid) downgrade is scheduled, `remainingBytes` is computed against the
   smaller of the current and target quota.
5. Returns `planCode`, `planName`, `source`, `quotaBytes`, `protectedBytes`, `reservedBytes`,
   `remainingBytes`, `overQuota`, `manualExpiresAt`.

Billing never removes a manual override (comment in `settle()`).

`periodEnd(start, interval)` adds one calendar month or year in UTC and clamps to the last
day of the month (for example 31 January plus one month is 28 or 29 February).

The worker's `MAINTENANCE` job (every 300 s when enabled) calls `EntitlementService.lock()`
for up to 100 accounts per run whose period has ended or whose manual override has expired,
so rollovers happen even if the customer is inactive (`operations.ts` `maintenance()`).

Migration 015 adds triggers that refresh `account_lifecycle.state` (for example
`OVER_QUOTA`, `GRACE_PERIOD`, `PAYMENT_PAST_DUE`, `CANCELED_SUBSCRIPTION`) whenever
`subscriptions` or `development_entitlements` change. These are labels only; they never
create deletion work (see the data lifecycle guide).

## Quota enforcement

Quota is enforced on the server when an upload is reserved
(`apps/api/src/uploads/upload.service.ts`):

- `lock()` locks the user, checks the session, and calls `EntitlementService.lock()` so the
  mirror quota is current.
- The reservation is one atomic statement:
  `UPDATE development_entitlements SET reserved_bytes=reserved_bytes+$size WHERE user_id=$1
  AND protected_bytes+reserved_bytes+$size<=quota_bytes`. If no row is updated, the upload is
  refused with a capacity error.
- Reservations are released when uploads expire, are cancelled or fail; protected bytes are
  counted after server verification.

An account that is over quota (for example after a downgrade, cancellation or grace expiry)
keeps every protected file. It simply cannot reserve new uploads until it is back under
quota. No code path deletes media because of billing state.

`EntitlementService.canReserveBytes()` exists but is not called from the upload service
(verified by search); the SQL `UPDATE` above is the enforcement.

Note: the reservation check uses `development_entitlements.quota_bytes`, which is the full
current quota. During a deferred downgrade only the displayed `remainingBytes` uses the
smaller target quota. A customer can therefore keep uploading up to the current plan after
scheduling a downgrade and be over quota when it takes effect. Whether this is intended is
unverified.

## Upgrades

An upgrade is a normal checkout for a plan whose quota is equal to or larger than the
current one (the same plan with a different interval is allowed). When it settles:

- The subscription row is overwritten with the new plan and price. The new period starts at
  the payment time; there is no proration or credit for unused time on the old plan.
- The old Paystack subscription code is queued in `billing_provider_jobs` for disabling,
  `provider_subscription_id` is cleared and `provision_state` becomes `PENDING`, so the
  worker creates a new recurring subscription.
- The entitlement switches to the new quota immediately (audit `UPGRADE`, or
  `SUBSCRIPTION_ACTIVATED` for a first purchase).

## Renewals and reconciliation

Recurring billing is created after the first verified payment, not at checkout.

`BillingService.reconcile(userId?, apply)` is run by:

- the `BILLING_RECONCILE` durable job. The `billing` schedule (every 300 s, migration 010)
  fans out one job per account with a subscription or checkout, 100 at a time;
- staff via `POST /internal/billing/users/:id/reconcile`.

For each account it:

1. If a Paystack subscription exists, fetches it, checks customer and plan, and settles every
   invoice reference (this is how renewals and missed webhooks are applied). If Paystack says
   it is non-renewing, complete or cancelled, marks the local subscription to cancel.
2. Settles up to 10 recent `PENDING`, `READY` or `FAILED` checkouts (recovers lost webhooks).
3. Processes up to 10 pending `billing_provider_jobs`: disables each Paystack subscription
   (`POST /subscription/disable` using the subscription's `email_token`) and marks the job
   `DONE` (audit `PROVIDER_RENEWAL_DISABLED`).
4. If the account is active, not cancelling, and has no Paystack subscription, provisions
   one: takes the last successful transaction, re-verifies it to get the reusable card
   authorization, and calls `createSubscription()` with a start date of the current period
   end (or the scheduled change date). `createSubscription()` first looks for an existing
   active subscription for the same plan on that customer and reuses it only if there is
   exactly one with the right next payment date (never repeats an ambiguous create). The
   result must match customer, plan and start date within 60 s. Sets `provision_state =
   'READY'` (audit `RENEWAL_PROVISIONED`).

Each successful renewal settled via a subscription moves the period forward from the
payment time and audits `RENEWAL_SUCCEEDED`.

Reconciliation is paused by `BetaPolicy.pausedJobs()` on staging unless beta payments are
enabled or the owner payment test is active, and whenever the `worker_billing` switch is
blocked.

## Cancellation

`POST /billing/cancel`:

- Requires a subscription that is not already `CANCELED` or `EXPIRED`, and no prepaid
  scheduled change.
- Sets `cancel_at_period_end=true`, status `CANCEL_AT_PERIOD_END`, clears any scheduled
  change, queues the Paystack subscription for disabling, audits
  `CANCELLATION_REQUESTED`.
- The paid quota remains until the period end. Then `EntitlementService.lock()` sets status
  `CANCELED` and the quota returns to 5 GB.

Cancellation through Paystack itself (`subscription.disable` / `subscription.not_renew`
webhooks, or seen during reconciliation) has the same effect (audit
`PROVIDER_CANCELLATION`).

Account deletion requests also queue provider cancellation and set the subscription to
cancel (see the data lifecycle guide).

## Downgrades (scheduled and deferred)

Two kinds of scheduled change exist, distinguished by `subscriptions.scheduled_prepaid`
(migration 018):

| Kind | How it is created | Paid when | Applied when |
| --- | --- | --- | --- |
| Prepaid (`scheduled_prepaid=true`, the default for rows that existed before 018) | Older behaviour: a checkout for a smaller plan was paid during an active period; `settle()` records `DOWNGRADE_SCHEDULED` | At checkout | `EntitlementService.lock()` applies it at period end |
| Deferred (`scheduled_prepaid=false`) | `POST /billing/plan-change` | At the next renewal, by the new smaller Paystack subscription | When the first payment of the new subscription, dated on or after the change date, is settled |

New checkouts for a smaller plan are now refused, so all new downgrades are deferred.

`POST /billing/plan-change` (`changePlan()`):

1. Requires an active, renewing, unexpired paid period and no existing prepaid change.
2. Requires a strictly smaller plan with exactly one active price, and current protected plus
   reserved bytes must already fit the smaller quota.
3. Validates the target price with Paystack.
4. Disables the current Paystack subscription right away and confirms with Paystack that it is
   non-renewing (otherwise fails with "Previous renewal cancellation is not confirmed").
5. Stores `scheduled_plan_id`, `scheduled_price_id`, `scheduled_effective_at = current
   period end`, `scheduled_prepaid=false`, clears `provider_subscription_id` and sets
   `provision_state='PENDING'`. Nothing is charged (audit `DOWNGRADE_REQUESTED`).
6. Reconciliation then creates a new Paystack subscription for the smaller price starting at
   the change date.

At period end, because a deferred change is not applied by `lock()`, the account enters
`GRACE_PERIOD` with its current quota until the new subscription's first payment arrives.
`settle()` then applies the smaller plan, starts a new period from the payment, and clears
the schedule. A payment dated before the change date is rejected.

`POST /billing/plan-change/undo` removes a deferred change: it disables whichever Paystack
subscription exists, clears the schedule, sets `provision_state='PENDING'`, and
reconciliation re-creates a subscription for the current plan (audit `DOWNGRADE_UNDONE`).
A prepaid change cannot be undone by the customer ("requires support review").

The web UI shows "Schedule downgrade - nothing charged today" and "Undo downgrade"
(`apps/web/components/billing.tsx`), and only enables the downgrade button if current usage
fits.

## Failed payments and grace periods

- `invoice.payment_failed` for a renewal newer than the last payment sets status
  `PAST_DUE` while the period is still running, or `GRACE_PERIOD` if it has ended (audit
  `RENEWAL_FAILED`).
- Every subscription has `grace_period_end = current_period_end + 7 days`.
- During `PAST_DUE` and `GRACE_PERIOD` the paid quota stays in force.
- When the grace period ends without a successful renewal, `lock()` sets `EXPIRED` and the
  quota falls to 5 GB. Files are kept; new uploads pause if over quota.
- A later successful payment (through `invoice.update` or reconciliation) restores the paid
  plan.

No email is sent to the customer about failed payments or grace periods (no billing email
kind exists in `apps/api/src/hardening/email.ts`; verified by search).

## Owner-only TEST checkout

To test real Paystack TEST payments on staging without opening payments to anyone else,
there is a narrow, time-boxed mode.

`ownerPaymentTestConfiguration()` in `infrastructure/railway/owner-payment-test.cjs` is
active only if `OWNER_PAYMENT_TEST_ENABLED=true`, and then refuses to start unless:

- `NODE_ENV=production`, `APP_ENV=staging`, `STORAGE_ENVIRONMENT=staging`,
  `STORAGE_PROVIDER=backblaze_b2`, `OWNER_DEVICE_TEST_ENABLED=true`, `BILLING_ENABLED=true`,
  `PAYSTACK_ENVIRONMENT=TEST`;
- `PAYSTACK_SECRET_KEY` is a TEST key;
- every broad or destructive flag is `false` (`BETA_ENABLED`, `BETA_ALLOW_*`,
  `CUSTOMER_REGISTRATION_ENABLED`, `ENABLE_FREE_UP_SPACE`, `ACCOUNT_DELETION_ENABLED`,
  `ACCOUNT_DELETION_EXECUTION_ENABLED`, `RETENTION_EXECUTION_ENABLED`, `RESTORE_ENABLED`);
- TLS verification is not disabled;
- `OWNER_PAYMENT_TEST_ACCOUNT_ID` equals `OWNER_DEVICE_TEST_ACCOUNT_ID` and
  `OWNER_PAYMENT_TEST_RESOURCE_HASH` equals `OWNER_DEVICE_TEST_RESOURCE_HASH`;
- `OWNER_PAYMENT_TEST_STARTS_AT`/`EXPIRES_AT` form a window of at most 24 hours inside the
  owner device test window.

Outside the window the mode is "inactive": checkout and reconciliation stop, but the API
still starts.

While configured:

- Checkout, cancel and plan changes require the approved account's live, verified,
  non-abusive **web** session (`privateTestAccess()` in `service.ts`), and the `checkout` and
  `worker_billing` switches must be open.
- `settle()`, failure/cancel webhooks and reconciliation only act on that one account.
- The owner device test itself (`apps/api/src/beta/owner-test.ts`) limits uploads to a single
  device, 2 files / 64 MB (smoke profile) or 100 files / 1 GB (project profile).

### Creating TEST plans in Paystack

`scripts/paystack-test-plans.mjs` creates or verifies the 14 TEST plans (7 tiers x monthly
and annual) named `Acloud TEST <label> <interval> 2026-10`, with amounts equal to the approved
catalogue times 100 (annual = 10 x monthly).

```sh
node scripts/paystack-test-plans.mjs --key-file <private key file, mode 600> --output <private output.json>          # dry run
node scripts/paystack-test-plans.mjs --key-file <private key file, mode 600> --output <private output.json> --apply  # create missing plans
```

- Only accepts `sk_test_` keys, read from a non-symlink file with no group/other permissions.
- Lists existing plans first and stops if any same-named plan does not match exactly; it
  never edits existing plans.
- Writes the verified `PLN_...` codes to the output file (mode 600). It never prints the key
  and never creates charges.
- It does **not** insert `billing_prices` rows. An operator must insert matching rows
  (environment `TEST`) and activate them.

There is no equivalent script for LIVE plans.

## Storage cost model

`storageCostEstimate()` in `apps/api/src/billing/storage-cost.ts` is shown in the staff
billing overview. It is a planning estimate only; the comment says it excludes replicas,
versions, thumbnails, traffic, tax and compute.

It computes, from `entitlements`, `development_entitlements` and unexpired
`manual_entitlements`:

| Field | Meaning |
| --- | --- |
| `overQuotaAccounts` | Accounts whose protected bytes exceed their effective quota |
| `excessBytes` | Total protected bytes above quota |
| `paidExcessBytes` | Excess bytes on accounts whose source is `SUBSCRIPTION` |
| `freeAccountBytes` | Protected bytes on free accounts |
| `estimatedExcessUsdMonth` | `excessBytes / 1e12 * rate` |
| `estimatedFreeAccountUsdMonth` | `freeAccountBytes / 1e12 * rate` |
| `estimatedUnpaidUsdMonth` | `(free + paid excess) / 1e12 * rate` |
| `budgetExceeded` | unpaid estimate >= `UNPAID_STORAGE_BUDGET_USD_MONTH` |
| `automaticDeletionEnabled` | always `false` |

`rate` is `STORAGE_ESTIMATE_USD_PER_TB_MONTH` (default 6.95). Both settings are validated
(rate 0-1000, budget 0-1,000,000).

The same overview also reports free/paying/monthly/annual counts, past due, grace,
cancelling, over-quota counts, payment counts, gross revenue by currency, and MRR/ARR
estimates from `ACTIVE`, non-cancelling, `READY` subscriptions.

## Staff tools

From the admin console (`/admin/billing`, SUPERADMIN only because it needs the `admins`
permission) staff can view the overview, filter `PAST_DUE`, `GRACE_PERIOD` or `OVER_QUOTA`
accounts, view one account's billing detail, and trigger reconciliation. Staff can also set
a manual quota override with optional expiry (`POST /internal/users/:id/quota`, `quota`
permission, SUPERADMIN only; the quota cannot be set below current usage). See
[web-app.md](web-app.md) for the console.

## What must be configured in Paystack

1. A Paystack business account that supports NGN recurring card payments (TEST and LIVE).
2. For each environment, 14 plans (each paid tier x monthly/annual) whose amount (kobo),
   currency `NGN`, interval (`monthly`/`annually`) and domain match the `billing_prices` rows
   exactly. The code checks this on every checkout and plan change.
3. The secret key for that environment, stored only as `PAYSTACK_SECRET_KEY` in the Railway
   API and worker services. The same key verifies webhooks.
4. A webhook URL pointing at the API: `<API_PUBLIC_ORIGIN>/billing/webhooks/paystack`. The
   handled events are `charge.success`, `invoice.update`, `invoice.payment_failed`,
   `subscription.disable` and `subscription.not_renew`.
5. Card channel enabled (checkout is initialized with `channels: ['card']`).
6. No callback URL needs configuring in the dashboard; it is sent per transaction as
   `<WEB_ORIGIN>/billing/success`.

Then in the database: insert matching `billing_prices` rows for the environment, set them
`active=true` with an `effective_at` in the past, and enable the `billing` and `maintenance`
rows in `durable_schedules` (they are created disabled and no code enables them).

## Tests

- `apps/api/test/billing.integration.ts` (57 tests, real PostgreSQL, Paystack mocked)
- `apps/api/test/billing-migration.integration.ts`
- `apps/api/test/paystack-provider.test.ts`, `payment-configuration.test.ts`,
  `storage-cost.test.ts`, `owner-payment-test.test.ts`
- `infrastructure/railway/owner-payment-test.test.mjs`
- `apps/web/test/billing.test.tsx`

## Known gaps before launch

- **No LIVE prices or plans exist.** No migration or script inserts `billing_prices`; LIVE
  Paystack plans and LIVE price rows must be created by hand, and
  `scripts/paystack-test-plans.mjs` only handles TEST keys (`scripts/paystack-test-plans.mjs`,
  `apps/api/migrations/007_billing.sql`).
- **Live payment acceptance has not happened.** Payments are only reachable on staging
  through beta admission gates or the owner-only TEST window; PAYSTACK_SETUP.md says no real
  customer billing is accepted until live configuration and acceptance are approved
  (`apps/api/src/billing/configuration.ts`, `docs/PAYSTACK_SETUP.md`).
- **Owner-only TEST checkout is test-only scaffolding.** It is limited to one account, 24
  hours, and staging (`infrastructure/railway/owner-payment-test.cjs`). Whether the TEST
  purchase acceptance in PAYSTACK_SETUP.md has been completed is not recorded in the repo
  (unverified).
- **Scheduled jobs start disabled.** `durable_schedules` rows (`billing`, `maintenance`, etc.)
  are inserted with `enabled=false` and no code or script enables them; renewal provisioning,
  provider cancellation and period rollover depend on them
  (`apps/api/migrations/010_production_hardening.sql`, `apps/api/src/hardening/jobs.ts`).
- **No customer billing emails.** No receipt, failed-payment, grace-period or
  cancellation-confirmation email exists (`apps/api/src/hardening/email.ts`).
- **Renewal `charge.success` events are ignored**; renewals depend on `invoice.update`
  webhooks or the 5-minute reconciliation (`apps/api/src/billing/service.ts` `settle()`).
- **Upgrades are not prorated** and restart the billing period at payment time; customer-facing
  disclosure of this is not evident in the UI (`apps/api/src/billing/service.ts` `settle()`,
  `apps/web/components/billing.tsx`).
- **Deferred downgrade quota is not enforced at reservation**; uploads can continue up to the
  current quota after scheduling (`apps/api/src/uploads/upload.service.ts` line 59 vs
  `apps/api/src/billing/entitlement.ts`).
- **Manual review states have no tooling**: `CANCELED_RENEWAL_REVIEW`,
  `DELETION_PAYMENT_REVIEW`, `STALE_PAYMENT_RETAINED` and prepaid changes needing "support
  review" are only audit rows; there is no refund or review endpoint
  (`apps/api/src/billing/service.ts`).
- **No refund handling.** No refund or dispute webhook (`refund.*`, `charge.dispute.*`) is
  processed (`apps/api/src/billing/service.ts` `webhook()`).
- **`provision_state='AMBIGUOUS'`** exists in the schema but is never set by code; ambiguous
  provider state surfaces only as a failed reconciliation count
  (`apps/api/migrations/007_billing.sql`, `apps/api/src/billing/service.ts`).
- **Rate limit is per process** (in-memory map), not shared across API instances
  (`apps/api/src/billing/controller.ts` `BillingRateLimit`).
- **Tax/VAT and invoicing** are not modelled; the cost estimate explicitly excludes tax
  (`apps/api/src/billing/storage-cost.ts`).
- **Terms and disclosures**: PAYSTACK_SETUP.md requires clear disclosure of first-period and
  downgrade behaviour before a paid release; there is no terms-of-service page in the web app
  (`docs/PAYSTACK_SETUP.md`, `apps/web/app`).
