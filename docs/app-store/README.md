# App Store release: Acloud for iPhone and iPad

Prepared December 2026 while the Apple Developer Program membership was under
review. Companion files:

- [listing.md](listing.md): App Store listing text, review notes, screenshot plan.
- [privacy-label.md](privacy-label.md): answers for App Store Connect "App Privacy".
- Privacy policy text: [../legal/PRIVACY_POLICY_DRAFT.md](../legal/PRIVACY_POLICY_DRAFT.md)
  (published at `https://useacloud.com/privacy` once the bracketed fields are filled).

## Release identity (decided in the repo)

| Setting | Value | Where |
| --- | --- | --- |
| Bundle ID (App Store) | `com.useacloud.app` | `apps/ios/Configuration/Beta.xcconfig` |
| Bundle ID (Debug) | `com.useacloud.app.dev` | `apps/ios/project.yml` |
| Version / build | `1.0.0` / `1` | `apps/ios/project.yml` base settings (only place) |
| Devices | iPhone and iPad, iOS 17+ | `TARGETED_DEVICE_FAMILY`, `deploymentTarget` |
| Orientations | iPhone portrait; iPad all four (needed for iPad multitasking) | Info plists |
| Encryption export | `ITSAppUsesNonExemptEncryption = NO` (HTTPS and hashing only) | Info plists |
| App icon | 1024 px opaque PNG plus dark and tinted variants | `Assets.xcassets/AppIcon.appiconset` |
| Launch screen | Navy `#08315A` with the Acloud "A" | `LaunchBackground`, `LaunchLogo` assets |

The bundle ID cannot be changed after the first upload to App Store Connect.
Change it now if `com.useacloud.app` is not wanted.

Every new upload needs a higher `CURRENT_PROJECT_VERSION`. Raise
`MARKETING_VERSION` for each App Store release.

## Building the App Store configuration

Apple requires Xcode 26 or later (iOS 26 SDK) for uploads since 28 April 2026.

The Release configuration reads `Configuration/Beta.xcconfig`. For an App Store
build set:

```
BETA_ENVIRONMENT = production
BETA_DEVELOPMENT_TEAM = <10-character Team ID from the membership>
BETA_API_BASE_URL = https://api.useacloud.com
BETA_WEB_BASE_URL = https://useacloud.com
BETA_STORAGE_ORIGIN = <production B2 S3 endpoint>
BETA_DEPLOYMENT_FINGERPRINT =            (leave empty for production)
```

Then on a Mac: `cd apps/ios && xcodegen generate`, archive the `BackupClient`
scheme (Release), and run the preflight against the archive:

```
BETA_ARCHIVE_PATH=<path>.xcarchive BETA_ENVIRONMENT=production ... node scripts/beta-release-preflight.mjs
```

The preflight refuses staging hosts, a leftover staging fingerprint, a missing
website origin, a missing export-compliance answer and ad-hoc signing.

## Fixed in this change

- Production builds could not sign in, back up or restore: the empty
  deployment fingerprint was treated as a broken staging binding. Production
  builds now skip the staging fingerprint; staging betas still require it.
- The API answered `/beta/admission` from the beta flags, which are always off
  in production, so the Release app refused every backup there. It now answers
  from the enabled launch (integration test in `apps/api/test/launch.integration.ts`).
- Login sent a fixed app version `0.1.0`; it now sends the installed version,
  so `LAUNCH_MIN_APP_VERSION` works.
- "This iPad" copy changed to "this device"; permission prompts no longer say
  "beta".
- Privacy manifest declares the file-timestamp API (reason C617.1) used by the
  preview cache. Missing reasons are rejected at upload.
- CI compiles the production Release configuration as well as Debug.
- `scripts/test/app-store-readiness.test.mjs` checks the above and fails if any
  price, subscribe, upgrade or checkout wording appears in the app.

## App Review guideline 3.1.1 / 3.1.3 (no in-app purchase)

Billing is web-only through Paystack and the iOS app is free. Under the
multiplatform services rule (3.1.3(b)) the app may unlock what the customer
bought on the website, but the app, its listing and its screenshots must not
show prices, plan offers, "subscribe/upgrade on our website" wording or links to
checkout.

Audit result (December 2026): no prices, purchase wording or checkout links in
`apps/ios`. The app shows the customer's current plan name and capacity, which
is allowed. It links to the website only for sign-up (free account), password
recovery, account deletion and the privacy policy; none of those pages link to
pricing from their header. Residual risk: the website logo links to the home
page, which may show plans. Re-check the guidelines before submitting; Apple
changes them often.

## Before submitting: owner and operations items

App Review uses the live production service, so these must be true first.

1. **Production is running and open** (`LAUNCH_ENABLED=true`, gates recorded),
   with real-media evidence so `/beta/admission` admits backups.
2. **Demo account for App Review**: a verified production account that has
   accepted the notice, with a few generated test photos already Protected.
   Put the credentials in App Review Information (see listing.md). Do not use a
   personal account.
3. **Account deletion works from the app** (guideline 5.1.1(v)). The app links
   to `/account/delete`; production must have `ACCOUNT_DELETION_ENABLED`,
   `PRIVACY_RETENTION_APPROVED` and `ACCOUNT_DELETION_EXECUTION_ENABLED` set,
   or the reviewer will see deletion as unavailable and reject the build.
4. **Privacy policy published** at `https://useacloud.com/privacy` (the site
   refuses to show it while bracketed fields remain) and the support page live
   at `https://useacloud.com/support`.
5. **Restore**: `RESTORE_ENABLED=true` and the RESTORE admission recorded, or
   the Saved tab will say restore is unavailable during review.
6. **Physical iPhone test** of a Release build against production. PhotoKit
   upload on a physical iPhone is still UNVALIDATED (AGENTS.md).

## After Apple approves the membership

These need the account and are not done yet:

1. Note the Team ID; set `BETA_DEVELOPMENT_TEAM`.
2. Register the App ID `com.useacloud.app` (Certificates, Identifiers & Profiles).
   No extra capabilities are needed.
3. Create the app record in App Store Connect: name, primary language English
   (U.K.) or (U.S.), bundle ID, SKU (for example `acloud-ios`).
4. Fill in App Privacy from privacy-label.md, the age rating questionnaire,
   pricing "Free", and availability (start with Nigeria, add others when the
   legal review allows).
5. Archive, run the preflight, upload with Xcode Organizer or Transporter.
6. TestFlight: internal testing first (no review), then external testers
   (needs Beta App Review).
7. Add screenshots and listing text, attach the build, submit for review.
