# Paystack staging setup and acceptance

Prepared locally; no keys, price activation, charge or hosted migration is implied.

## Prepared implementation

Website-only hosted checkout, signed raw-body webhook validation, server-side transaction verification, idempotent payment evidence, immutable price versions, monthly/annual subscriptions, cancellation, grace periods and reconciliation already exist. This update adds the unpriced STANDARD_32 catalogue tier (32,000,000,000 bytes), payment availability UI, disabled checkout until configuration/acceptance is ready, exact canonical Paystack plan validation, and clearer plan/price confirmation and status refresh.

Apply additive migration 017 after 016 during an explicitly authorized deployment. It creates no price and changes no existing customer entitlement, quota, protected file or subscription. Do not edit already-applied migration 007.

## Inputs still needed

- Owner approved the NGN display catalogue below on 19 October 2026. Configure matching immutable server-side price versions and Paystack plan codes before activation; displayed amounts alone do not enable checkout.
- Paystack TEST secret key in Railway API and billing worker secret settings, never in a browser variable, native application, Git, issue, screenshot or chat transcript.
- Canonical Paystack plan codes for each approved monthly/annual price, with matching currency/amount/interval/TEST domain. Create immutable billing_prices versions; leave inactive until operator approval and provider validation. Do not overwrite past prices.
- Paystack dashboard webhook registration: https://api-staging.useacloud.com/billing/webhooks/paystack
- Fixed browser return: https://staging.useacloud.com/billing/success

The current backend integration uses the server secret key, not an embedded client SDK/public key. The webhook signature uses that same Paystack secret; do not invent an independent webhook signing secret.

## Activation sequence

1. Keep BILLING_ENABLED=false while installing code and migration. Review prices and TEST plan mappings.
2. Restricted OWNER_DEVICE_TEST mode intentionally requires payments off. Moving to payment testing needs the approved beta configuration; do not silently remove its safeguards or mark acceptance evidence PASS.
3. Set PAYSTACK_ENVIRONMENT=TEST and a TEST key. Staging never accepts a live key. Validate Paystack account readiness and supported recurring card payments.
4. Complete PAYSTACK, APPROVED_PRICES, BILLING_REVIEW, WEBHOOK, BILLING_WORKER, PAYMENT_SUPPORT and mandatory beta acceptance requirements. Open the intended checkout/billing-worker switches only with real evidence. Readiness reflects these gates; it does not create evidence or enable them.
5. In the authorized payment test environment, configure BILLING_ENABLED, BETA_ENABLED and BETA_ALLOW_PAYMENTS deliberately. Verify API and worker share matching settings and immutable price rows; validate remote plans before any test checkout.
6. Exercise TEST checkout, signed successful webhook, matching amount/currency/customer/domain, idempotent replay and server quota replacement. Confirm the return URL alone cannot activate capacity.
7. Verify reconciliation recovers a delayed webhook, renewal provisioning uses reusable authorization, cancellation retains paid capacity until period end, failures preserve protected media, and stale/out-of-order events do not regress newer entitlements.

The first period is a one-off exact-price card checkout; recurrence is provisioned only after verified evidence. A lower-capacity purchase schedules the change at the current period end. Clearly disclose this behavior before a paid release. No real customer billing is accepted until live configuration, prices and acceptance are explicitly approved.

Official references: https://paystack.com/docs/payments/webhooks/ , https://paystack.com/docs/payments/subscriptions/ , https://paystack.com/docs/api/plan/ .

## Owner-approved NGN catalogue — 19 October 2026

| Plan | Monthly (NGN) | Annual (NGN) |
| --- | ---: | ---: |
| Free 5 GB | 0 | 0 |
| 32 GB | 599 | 5,990 |
| 64 GB | 999 | 9,990 |
| 128 GB | 1,999 | 19,990 |
| 256 GB | 3,499 | 34,990 |
| 512 GB | 6,499 | 64,990 |
| 1 TB | 10,999 | 109,990 |

Regular 2 TB is no longer sold (owner decision, 20 December 2026). Existing 2 TB subscribers keep their plan; the plan row is inactive so it is not offered again.

## Archive plans (ACL-007) — owner-approved 20 December 2026

Cold storage: files come back within 48 hours, with free restores each month and ₦100 per GB above that. The plan rows (`ARCHIVE_*`, migration 024) start **inactive** and are offered only when `ARCHIVE_PLANS_ENABLED=true`. Create Paystack plans with these exact amounts before adding price rows.

| Plan | Monthly (NGN) | Annual (NGN) | Free restores / month |
| --- | ---: | ---: | ---: |
| Archive 128 GB | 699 | 6,990 | 2 GB |
| Archive 256 GB | 1,199 | 11,990 | 2 GB |
| Archive 512 GB | 1,999 | 19,990 | 2 GB |
| Archive 1 TB | 3,499 | 34,990 | 3 GB |
| Archive 2 TB | 6,999 | 69,990 | 5 GB |
| Archive 5 TB | 16,999 | 169,990 | 10 GB |

Choosing an archive plan requires accepting the cold-storage notice (recorded in `archive_tier_consents`). Moving from a Regular plan to an Archive plan is always scheduled for the next renewal. Larger needs go through "Request more storage": Archive from ₦3,499 and Regular from ₦17,999 per TB a month, minimum 3 TB, quoted by staff.

Annual is ten monthly payments (two months free), billed annually. Paystack minor-unit values are exactly the figures above multiplied by100. Display catalogue source: apps/web/lib/approved-prices.ts. Prices are display-only until matching active server price rows, canonical provider plan codes and readiness/acceptance are configured. The UI blocks mismatched, missing or ambiguous provider prices. Do not insert invented Paystack plan codes or replace historical immutable price rows.

## Private Paystack TEST profile — prepared 19 October 2026

The owner supplied a TEST key through a private local file. The provider authenticated it and all fourteen approved monthly/annual TEST plans were created and canonically verified. Matching staging database prices were inserted **inactive**; no customer quota, checkout, transaction or subscription was created by plan setup.

`OWNER_PAYMENT_TEST_ENABLED=true` permits a separately configured private payment exercise while the existing owner iPad media profile stays in place. It requires production runtime on isolated staging, the same owner account/resource binding, a TEST key, BILLING_ENABLED=true, all broad beta/live/destructive flags still false, and a payment window of at most 24 hours entirely inside the owner-device window. An expired payment window disables checkout and worker reconciliation without crashing media service restarts. Default behavior is unchanged when this profile is absent/false. It never records beta acceptance gates as PASS.

Checkout/cancellation require the approved owner's live, verified, non-abusive **web** session; another account or native device cannot use this payment capability. Both checkout and billing-worker switches must remain open. Signed settlement and reconciliation are restricted to that same account while the profile is configured. Original media download/restore restrictions remain unchanged. TEST entitlements never authorize live customer billing. The ordinary beta and production-live flows keep their prior acceptance requirements.

Activation requires publishing this code first, then installing the private profile variables on API and worker together, activating only the verified TEST price versions, and enabling the existing billing schedule. Do not enable BILLING_ENABLED on the older closed-staging image. Keep LIVE rows/keys untouched. Roll back by setting OWNER_PAYMENT_TEST_ENABLED=false **and** BILLING_ENABLED=false together on both services; optionally disable the billing schedule. Stop checkout and provider processing before closing an active test window manually.

Acceptance: use the registered website account to purchase the 32 GB monthly TEST plan, verify signed webhook + independent transaction verification, confirm 32,000,000,000-byte entitlement replacement, replay safety, cancellation/reconciliation, and preservation of existing media. Browser return/success screens alone are not payment proof. User must explicitly complete the Paystack TEST card flow; no card details are stored by Acloud.
